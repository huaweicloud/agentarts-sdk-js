# AgentArts DSH adapter

One DeepSeek Harness (DSH) Cordis plugin, two AgentArts capabilities:

- **会话持久化（始终启用）**：把 DSH 会话事件日志实时写入 AgentArts 记忆库的
  `/messages`，支持跨进程恢复、fork 与列表。行带 `skip_extract: true`，是纯存档，
  不参与记忆提取。DSH 事件与 Messages 入参的编码映射见 [CODEC.md](CODEC.md)。
- **长期记忆（可开关）**：华为云 AgentArts Memory 的共享跨会话长期记忆——
  `huawei_memory_search` / `huawei_memory_save` 两个工具、三种召回模式
  （auto / tool / off，默认 tool）与可选的会话结束捕获。行带
  `is_force_extract: true`，供平台提取记忆。

本包由 `dsh-agentarts-memory` 与 `dsh-agentarts-session-persistence` 两个插件合并
而来，部署坐标（Space、endpoint、API Key）共享一份。

## 云端 Session 双命名空间（合并后依然隔离）

两条消息流的编码互不兼容，因此即使合并成一个插件，它们在同一个 Space 中仍各占
一个 Session 命名空间，绝不混写：

| | 会话持久化 | 记忆功能 |
| --- | --- | --- |
| Session id | `<dsh session id>`（原样） | `<sessionIdPrefix><dsh session id>`（默认 `memory-`） |
| Message 行 id | `hmsg-<offset>` | 由服务端分配 |
| 行元数据 | `meta.harness`（`codec: dsh/v1`） | 无 |
| 提取标记 | `skip_extract: true`（不参与提取） | `is_force_extract: true`（参与提取） |

混写同一个 Session 会在读取时报 `Invalid runtime message identity`，写入时报
`SESSION_MESSAGE_POSITION_CONFLICT`。记忆功能写入前会检查目标 Session 的归属标记，
发现是持久化层的 Session 会显式拒绝而不是悄悄损坏日志。

## 安装与启动

插件运行使用[工作区要求的 Node.js 版本](../../package.json)（Node 20+）。从源码构建
时在 `agentarts-sdk-js` 根目录运行 `pnpm install --frozen-lockfile`，再到本包目录
运行 `pnpm build`。

```bash
dsh plugin --profile tui add /absolute/path/to/huaweicloud-agentarts-dsh-0.1.0.tgz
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
| `AGENTARTS_MEMORY_USER_ID` | ⚠️ | 记忆功能的 `actor_id`；**必须与写入方的 actor id 一致**，否则召回静默返回空 | `dsh-user` |
| `AGENTARTS_MEMORY_RERANK` |  | 记忆搜索重排：`1`/`true` 开，`0`/`false` 关 | 开 |
| `AGENTARTS_MEMORY_SESSION_ID_PREFIX` |  | 记忆功能云端 Session id 的命名空间前缀，永不为空 | `memory-` |

在 Cordis 配置中选择 `authType: API_KEY`（默认）或 `authType: IAM`。`endpoint` 与
`spaceId` 优先读取非空环境变量，其次读取 Cordis 配置。`apiKey` 是秘密字段，显式非
空值优先于环境变量，建议通过环境变量注入。

**IAM 模式**只影响会话持久化：它从 [AgentArts 运行时 metadata
服务](https://support.huaweicloud.com/highcode-agentarts/agentarts_10_226.html) 获取
临时 AK/SK 与 `SecurityToken`，进程内缓存并在到期前刷新，用 V11 签名调用数据面。
记忆功能使用独立的 Bearer-only 客户端——IAM 模式下若未同时导出
`HUAWEICLOUD_SDK_MEMORY_API_KEY`，记忆功能保持挂载但 inactive（工具/召回/捕获不可用），
会话持久化不受影响。

## 插件配置

环境变量优先；patch 行内的值只是本地运行的 fallback 与行为开关：

```yaml
- id: agentarts-dsh
  name: '@huaweicloud/agentarts-dsh'
  config:
    authType: API_KEY
    memory:
      enabled: true               # 总开关：false 时只有会话持久化
      actorId: ''                 # fallback: $AGENTARTS_MEMORY_USER_ID
      assistantId: dsh
      sessionIdPrefix: 'memory-'  # fallback: $AGENTARTS_MEMORY_SESSION_ID_PREFIX
      timeoutMs: 5000
      rerank: true                # fallback: $AGENTARTS_MEMORY_RERANK
      recall:
        mode: tool                # auto | tool | off（默认 tool）
        timeoutMs: 1000           # 模型前的搜索截止时间
        topK: 5
        minScore: 0.35
        maxInjectTokens: 600
        cacheMs: 60000
        minQueryChars: 8
      tools:
        enabled: true
      capture:
        enabled: false
        maxMessages: 40
```

最简单的开关是 **Plugins** 列表里该行的 toggle——卸载插件而不改配置。

## 记忆功能能做什么 / 不能做什么

| 能力 | 开关 | 行为 |
| --- | --- | --- |
| 记忆功能整体 | `memory.enabled` | `false` 时什么都不注册，只有会话持久化 |
| 工具 | `memory.tools.enabled` | `huawei_memory_search` 和 `huawei_memory_save`（把事实排入短期记忆，平台异步提取长期记忆） |
| 召回 | `memory.recall.mode` | 默认 `tool`：不注入，告知模型记忆存在，由它决定何时搜索。`auto`：每轮第一步前搜索并前置注入最佳命中。`off`：无召回、无提示 |
| 捕获 | `memory.capture.enabled` | 会话结束后推送对话轮次供平台提取 |

召回与捕获是尽力而为：所有失败路径静默放行（召回跳过、捕获只记 warning），云服务
故障永远不会打断对话。召回用独立的短截止时间（`recall.timeoutMs`，默认 1000ms，
因为它挡在模型前面）；写入用 `timeoutMs`（5000ms）。

会话内命令：

```
/agentarts                 # 开关状态、space、就绪度
/agentarts help            # 能力与限制清单（按当前开关渲染）
/agentarts search 数据库    # 绕过模型直接查询云端记忆
```

不提供的：召回记忆无引用回溯；无平台合并/去重的控制；无删除工具；不是实时数据源。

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

- **注入发生在 `agent/pre-step`，不在系统提示段**。段提供者是同步的，而 AgentArts
  搜索是 HTTP；`agent/pre-step` 正是可以替换进入某步消息的瀑布。
- **注入上下文是冻结的、带标识的 user 消息**；来源声明写在文本里。
- **按 agent 去重**：多步轮次不会重复注入同一条记忆；被 token 预算截断的命中留在
  后续步骤仍可用。
- **只捕获对话**：工具调用与结果被丢弃——shell 输出恰是不应上传的内容。
- **记忆功能的数据面客户端是自包含的 fetch 实现**（`src/memory/gateway.ts`），
  与持久化层包装 SDK 的客户端（`src/shared/agentarts-memory-client.ts`）刻意分开：
  前者在模型前运行，需要短超时与错误降级语义；后者需要重试、幂等对账与 IAM 签名。
- **线上格式是转写而非导入**：请求形状复制自 SDK 源码；后端变化时改一个文件。
