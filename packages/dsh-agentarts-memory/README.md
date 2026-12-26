# @huaweicloud/dsh-agentarts-memory 是什么？

`@huaweicloud/dsh-agentarts-memory` 是 DeepSeek Harness（DSH）的一个 Cordis 插件。它提供三项能力：

1. **会话持久化**：把 DSH 会话事件日志写入华为云 AgentArts 记忆库（Memory）的 Messages 接口，重启后可恢复、可 fork、可列出；
2. **记忆提取**：开启后，把参与提取的会话行标记为可提取，由平台从会话日志提取长期记忆；
3. **长期记忆检索**：提供 `huawei_memory_search` 工具，并可选在每轮对话前自动召回记忆。

三项能力共用一个部署配置：一个记忆库 Space、一个数据面地址、一套认证凭据。

## 启用后的影响

安装并启用本插件后：

- **本地 JSONL 持久化被替换**。插件配置行会禁用 DSH 自带的 `session-persistence-jsonl`，会话日志改为写入云端记忆库。卸载本插件并恢复本地持久化行后，云端写入的会话不会自动回到本地（本地 JSONL 存的是本插件启用前的事件）；
- **平台身份固定**。默认 `identity.mode: static` 使用一对固定身份（`actor_id` 默认 `dsh-user`，`assistant_id` 默认 `dsh`）；多用户宿主应改用 `identity.mode: provider`，由宿主按会话解析身份（见「平台身份」）；
- **provider 模式需要宿主接入**。宿主在插件初始化前注册 `memoryIdentity` Cordis 服务，提供会话与身份的绑定。缺少该服务时 provider 模式初始化失败。

## 怎么安装？

插件支持 Node.js 20 及以上版本。使用 Node 20 时，当前依赖 `undici` 要求至少 20.18.1。

从源码构建：在 `agentarts-sdk-js` 仓库根目录安装依赖并构建全部包（插件依赖的 `@huaweicloud/agentarts-sdk` 导出指向其构建产物，须先在根目录构建）：

```bash
git clone https://github.com/huaweicloud/agentarts-sdk-js.git
cd agentarts-sdk-js
pnpm install --frozen-lockfile
pnpm build                # 根目录构建，包含 agentarts-sdk 与本插件
cd packages/dsh-agentarts-memory
pnpm pack                 # 生成 huaweicloud-dsh-agentarts-memory-0.1.0.tgz
```

在 DSH 侧安装打包产物：

```bash
dsh plugin --profile tui add /absolute/path/to/huaweicloud-dsh-agentarts-memory-0.1.0.tgz
```

## 怎么配置和启动？

部署参数从环境变量读取，配置行内的值只是未导出环境变量时的本地回退。默认认证是 API_KEY（Bearer）模式，启动前需注入数据面 API Key：

```bash
export AGENTARTS_MEMORY_SPACE_ID='your-space-id'
export AGENTARTS_MEMORY_DATA_ENDPOINT=https://memory.cn-southwest-2.huaweicloud-agentarts.com
export HUAWEICLOUD_SDK_MEMORY_API_KEY='your-api-key'
dsh --profile tui
```

三个变量中，Space ID 与数据面地址必填；API Key 在 API_KEY 模式必填（IAM 模式不需要）。

### 环境变量

| 变量 | 必填 | 含义 | 默认值 |
| --- | --- | --- | --- |
| `AGENTARTS_MEMORY_SPACE_ID` | ✅ | 记忆库 Space ID | — |
| `AGENTARTS_MEMORY_DATA_ENDPOINT` | ✅ | 数据面地址（HTTPS origin 或域名） | — |
| `HUAWEICLOUD_SDK_MEMORY_API_KEY` | ✅（API_KEY 模式） | 数据面 API Key（Bearer） | — |
| `HUAWEICLOUD_SDK_REGION` |  | IAM 认证区域；也读 `HUAWEICLOUD_REGION`、`OS_REGION_NAME` | `cn-southwest-2` |
| `AGENTARTS_MEMORY_USER_ID` |  | static 模式平台身份 `actor_id`；**必须与写入方的 actor id 一致**，否则召回静默返回空。provider 模式忽略 | `dsh-user` |
| `AGENTARTS_MEMORY_RERANK` |  | 记忆搜索重排：`1`/`true` 开，`0`/`false` 关 | 开 |
| `DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED` |  | 记忆提取开关，非空时优先于配置行：true/false/1/0 | 未设置（用配置行 `extract.enabled`） |
| `DSH_AGENTARTS_MEMORY_EXTRACT_TYPES` |  | 参与提取的事件类型白名单，英文逗号分隔、去空格、去重；空项或未知类型在初始化时报错 | 未设置（四种全选） |

### 配置行

```yaml
- id: dsh-agentarts-memory
  name: '@huaweicloud/dsh-agentarts-memory'
  config:
    authType: API_KEY           # API_KEY | IAM
    identity:
      mode: static              # static | provider（见「平台身份」）
    actorId: ''                 # static 模式 actor_id；回退 $AGENTARTS_MEMORY_USER_ID
    assistantId: dsh            # assistant_id；provider 未给出时也回退此值
    extract:
      enabled: false            # 记忆提取开关（默认关闭）
      # types:                  # 未设置：四种事件全选；[]：全部跳过
    memory:
      enabled: true             # 总开关：false 时只有会话持久化
      timeoutMs: 5000
      rerank: true              # 回退 $AGENTARTS_MEMORY_RERANK
      recall:
        mode: tool              # auto | tool | off（默认 tool）
        timeoutMs: 1000         # 每轮搜索截止时间
        topK: 5
        minScore: 0.35
        tokenBudget: 600
        cacheMs: 60000
        minQueryChars: 8
      tools:
        enabled: true
```

环境变量非空时优先于配置行。`apiKey` 是秘密字段，建议通过环境变量注入。IAM 模式（`authType: IAM`）要求 HTTPS 数据面，凭据从 [AgentArts 运行时 metadata 服务](https://support.huaweicloud.com/highcode-agentarts/agentarts_10_226.html) 获取，进程内缓存并在到期前刷新；两种模式下会话持久化与记忆功能均可用。

## 插件有哪些能力？

### 会话持久化（始终启用）

DSH 会话事件逐条写入记忆库 Messages 接口：事件 `seq` 即行偏移，行 id 为 `hmsg-<offset>`，批次带 `prev_seq` 与幂等键。支持跨进程恢复（打开时校验存储内容与身份）、会话 fork（复制父会话前缀）与会话列表。事件与行结构的编码映射见 [CODEC.md](CODEC.md)。

### 记忆提取（`extract.*`，默认关闭）

开启后，选中的会话行写入 `skip_extract: false`，由平台按其策略从会话日志提取长期记忆；未选中的行照常持久化并保持 `skip_extract: true`。对话日志只上传一次，提取判定在写入时进行，读取时不重算。判定规则与提取文本段格式见 [EXTRACTION.md](EXTRACTION.md)。

### 长期记忆（`memory.*`，可开关）

| 能力 | 开关 | 行为 |
| --- | --- | --- |
| 记忆功能整体 | `memory.enabled` | `false` 时不注册任何记忆功能，只有会话持久化 |
| 检索工具 | `memory.tools.enabled` | `huawei_memory_search`：语义检索共享长期记忆，返回带分数的命中与策略类型 |
| 召回 | `memory.recall.mode` | 默认 `tool`：不注入，提示模型记忆存在，由模型决定是否搜索。`auto`：每轮第一步获准进入后搜索，在 `tokenBudget` 预算内前置注入最佳命中。`off`：无召回、无提示 |

`huawei_memory_save` 是占位工具：接受要保存的事实，返回 `saved: false`，不写入任何云路径。记忆写入后续将基于专门的记忆写入接口实现，不走会话消息流。

## 默认行为与限制

- **召回是尽力而为**：所有失败路径静默跳过，云服务故障不会打断对话。召回使用独立短截止时间（`recall.timeoutMs`，默认 1000ms）与单次尝试；显式检索使用 `timeoutMs`（默认 5000ms）；
- **召回去重**：自动召回与检索工具共享当前会话可见的记忆，相同 ID 的记忆只在版本更新后补充。规则细节见 [CODEC.md](CODEC.md) 的「召回引用」；
- **写约束**：记忆库端点需支持 `prev_seq`；多进程共用一个 Space 时，每个会话应由一个进程写入；
- **fork 清理**：首次写入 fork 历史失败时会尝试清理本次创建的会话（需要 `agentarts:memorySpace:deleteCoreSpaceSession` 权限）。删除接口仅按 ID 定位，超时、429 或 5xx 后不会自动重发 DELETE；清理结果无法确认时错误会包含会话 ID 与原始写入；
- **身份一致性**：检索与召回按 `actor_id` 过滤。写入与检索的 actor 不一致时，召回静默返回空；
- **敏感内容**：开启提取后，工具参数与结果可能进入记忆，请先确认记忆库的敏感内容策略；
- **不提供的能力**：来源回溯、记忆删除工具、平台侧记忆合并与去重控制。

## 平台身份

### static 模式（默认）

一个插件实例使用一对固定身份。`actorId` 依次取配置行、`AGENTARTS_MEMORY_USER_ID`、默认值 `dsh-user`；`assistantId` 取配置行或默认值 `dsh`。此模式不查询身份服务，适合一个实例一对身份的场景。

### provider 模式（多用户宿主）

宿主在插件初始化前注册 Cordis 服务 `memoryIdentity`，按 DSH 原始会话 id 解析身份。插件导出 `MemoryIdentity`、`MemoryIdentityProvider` 与服务名常量 `MEMORY_IDENTITY_SERVICE`：

```ts
import { type MemoryIdentityProvider } from '@huaweicloud/dsh-agentarts-memory'

const provider: MemoryIdentityProvider = {
  async resolve(sessionId) {
    return bindings.get(sessionId)   // { actorId, assistantId? } 或 undefined
  },
}
ctx.provide('memoryIdentity', provider)
```

行为约束：

- 服务缺失或无 `resolve` 方法时初始化失败。`resolve` 返回值必须含非空 `actorId`；`assistantId` 缺省时使用插件配置。此模式忽略顶层 `actorId` 与环境变量指定的用户；
- 宿主负责调用方授权：在首次检查、创建或恢复会话前提供绑定；复用的会话在接受新输入前确认用户未变化。`list` 只返回能确认归属的会话，宿主须另行限制访问；
- 写入者在创建或打开会话时固定身份，后续所有行与检索沿用；绑定撤销、变更或查询失败的操作按 `SESSION_IDENTITY_UNBOUND` / `SESSION_IDENTITY_CONFLICT` 拒绝，绝不回退默认 actor；
- 读取历史前核对存储的 `actor_id` 与 `assistant_id`；无归属的历史会话按 `SESSION_IDENTITY_UNATTRIBUTED` 拒绝。fork 与子代理仅在目标会话明确返回 `undefined` 时继承父身份，身份冲突时拒绝创建。

## 怎么验证安装？

1. **启动检查**：运行 `dsh --profile tui`，插件初始化时校验 Space、端点与凭据，缺失时报错并拒绝注册（日志包含 `AGENTARTS_MEMORY_SPACE_ID` 等变量名）；
2. **持久化检查**：进行一轮对话后，在 AgentArts 控制台或用 `listMessages` 查看对应 Space 下以 DSH 会话 id 命名的 Session 及其消息行；
3. **召回检查**：`memory.recall.mode: tool` 时询问模型「我之前说过什么」，观察其调用 `huawei_memory_search`；`auto` 模式直接观察注入的 `[AgentArts memory]` 前缀文本。

## 测试

```sh
# monorepo 根目录
pnpm vitest run tests/unit/dsh
```

编码映射与行级校验规则见 [CODEC.md](CODEC.md)；提取判定与提取文本段格式见 [EXTRACTION.md](EXTRACTION.md)。IAM 数据面授权项与委托配置见[记忆库身份策略参考](https://support.huaweicloud.com/api-agentarts/Permission5_0.html)。
