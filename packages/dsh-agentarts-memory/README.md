# AgentArts 记忆插件

`@huaweicloud/dsh-agentarts-memory` 将 DeepSeek Harness（DSH）的会话日志保存到华为云 AgentArts 记忆库。你可以在重启后恢复会话、列出会话或从已有会话创建分支。插件还提供长期记忆检索，支持按需开启记忆提取和自动召回。

**启用前请确认存储位置。** AgentArts 会话存储启用后，新会话日志写入云端。关闭记忆提取或检索后，插件仍会上传会话日志。本地和云端历史保留在各自的存储中，切换存储不会迁移历史会话。

## 安装和启动

使用 Node.js 20.x 时，最低版本为 20.19.0。使用更新的 Node.js 时，请选择 22.12.0 或以上版本，并满足所用 DSH 的版本要求。

准备好 DSH、记忆库的 Space ID、数据面地址和 API Key。如果多个用户共用一个 DSH 实例，请先阅读[按会话设置用户身份](#按会话设置用户身份)。

在 DSH Desktop 的 **Settings → Plugins → Add Plugin → Install third-party plugin** 中选择本地 `.tgz` 文件。使用命令行时，在 `tui` 配置中安装插件，将下面的路径替换为插件包的绝对路径。

> **必须选择 `.tgz` 包，不要填解包后的目录路径。** Web 端 **Add plugin** 弹窗的提示文字是 “local directory path”，但目录路径会被当作 `link:` 安装：依赖（`@huaweicloud/agentarts-sdk` 等）不会安装，插件显示 Not running，设置页面不会出现。填 `.tgz` 的绝对路径（如 `/Users/you/Downloads/huaweicloud-dsh-agentarts-memory-0.1.0.tgz`）时依赖才会装齐、插件正常运行。

```bash
dsh plugin --profile tui add /absolute/path/to/huaweicloud-dsh-agentarts-memory-0.1.0.tgz
```

安装后插件会以 `AgentArts 记忆`（`AgentArts memory`）显示。Desktop 热安装期间继续使用现有会话存储。在 Desktop 设置页保存连接配置，然后完全退出并重新打开应用，以启用 AgentArts 会话存储。重启前可以继续打开工作区、创建会话和完成正在运行的任务。

在 CLI 和普通 Web profile 中，插件启用时仍会停用内置 JSONL 存储。缺少配置时，宿主等待 AgentArts 持久化服务就绪。预先填写连接配置可以避免等待。若日志提示另一持久化服务仍占用注册，请检查是否启用了其他会话存储插件。

### Desktop 0.4.0-rc.1 本地安装包升级

1. 先结束正在运行的任务。旧版正在持有 AgentArts 会话存储时，卸载会让旧服务退出，应把它视为一次维护操作。
2. 在插件页卸载旧版。将旧安装包移到别处备份，把新版放到**原目录并沿用原文件名**。例如上次选择了 `~/Downloads/huaweicloud-dsh-agentarts-memory-0.1.0.tgz`，这次也应选择这个文件，避免使用浏览器自动添加 ` (1)` 的副本。
3. 安装新版并核对配置，然后完全退出并重开 Desktop。已有完整连接配置的 profile 会在新进程启动时选用 AgentArts。

如果更换了安装包路径，Desktop 可能继续执行缓存的旧代码。若已从其他路径安装并遇到 `sessionPersistence` 重复注册，请完全退出 Desktop（macOS 按 ⌘Q）后重新打开。

### Desktop 配置方法

在 Desktop 或 Web 插件管理页的 **设置** 标签页填写记忆库 ID、接入地址和认证信息。接入地址输入框中的示例不会自动保存。

标有红色星号的字段为必填项。使用 API 密钥认证时，也可以通过凭证引用提供密钥。点击密钥框中的眼睛可查看或隐藏本次输入。重新打开设置时，已保存的密钥显示为掩码，宿主不会将原文传回页面。

保存 AgentArts 连接配置时，DSH 宿主使用本次配置请求一次会话列表（`limit=1`），验证超时为 3 秒。空列表也算成功。验证失败时，页面保留输入，原配置不变。验证通过后才保存设置。此检查只验证会话列表读取权限，无法确认写入或记忆检索权限。直接编辑 YAML 不触发这项检查。

Desktop 页面的「重启后的会话存储」可以选择 AgentArts 或本地（JSONL）。保存后，页面会提示待生效的变更。切回本地时无需连接云端即可保存。如果准备卸载正在提供 AgentArts 存储的插件，先保存本地模式，重启确认本地存储已生效，再卸载插件。

未改动的密钥由宿主读取。首次使用或切换到自定义接入地址时，请重新填写 API Key，或先在宿主配置该地址，再使用凭证引用或 IAM。

在 **高级设置** 中可调整以下内容。

- **凭证与会话身份**管理凭证引用、用户身份、用户 ID 和助手 ID。
- **记忆提取**默认覆盖用户输入和助手回复。勾选「同时从工具调用中提取记忆」可纳入工具参数和结果。
- **记忆召回**提供自动召回、由模型按需检索和关闭召回三种选择。匹配分数、条数、时限、缓存及上下文预算可在 profile 补丁文件中调整。

设置页会显示已有的提取范围。通过 YAML 指定的自定义组合可以继续使用，也可选择「改用对话提取」。由宿主环境变量控制的选项会标明来源，并在页面上锁定。打开页面或保存其他设置会保留原配置。

Desktop 的存储类型、接入地址、记忆库、认证方式、密钥配置和会话身份在重启后生效。凭证服务中同一个引用指向的密钥仍可实时轮换。记忆提取和召回设置继续即时生效。普通 Web 和 CLI 保留原有的连接热更新行为。环境变量的优先级仍适用。需要预置配置时，可以通过 profile 补丁文件写入相同的设置。Desktop 的补丁文件为 `$DSH_HOME/profiles/desktop/cordis.patch.yml`，默认为 `~/.dsh/profiles/desktop/cordis.patch.yml`。

```yaml
- id: dsh-agentarts-memory
  config:
    desktopSessionStorage: agentarts
    spaceId: your-space-id
    endpoint: https://memory.cn-southwest-2.huaweicloud-agentarts.com
    authType: API_KEY
    apiKey: your-api-key
    actorId: your-user-id
```

也可以在启动 Desktop 的环境中设置 `AGENTARTS_MEMORY_SPACE_ID` 和 `AGENTARTS_MEMORY_DATA_ENDPOINT`，它们优先于设置页与配置项。默认凭证引用读取 `HUAWEICLOUD_SDK_MEMORY_API_KEY`。Desktop 的崩溃报告目录可能没有普通启动日志。请先查看插件详情中的组件状态和设置页提示。

首次安装需要从 npm 下载依赖。默认使用 API Key 认证。在启动 DSH 的进程环境中设置以下变量。将示例值替换为你的记忆库配置，数据面地址使用记忆库所在区域的 HTTPS 地址。

```bash
export AGENTARTS_MEMORY_SPACE_ID='your-space-id'
export AGENTARTS_MEMORY_DATA_ENDPOINT='https://memory.cn-southwest-2.huaweicloud-agentarts.com'
export HUAWEICLOUD_SDK_MEMORY_API_KEY='your-api-key'
export AGENTARTS_MEMORY_USER_ID='your-user-id'
dsh --profile tui
```

默认的 `static` 模式为所有会话使用同一个用户和助手。用户 ID 依次取非空的 `AGENTARTS_MEMORY_USER_ID`、`actorId` 和默认值 `dsh-user`。助手 ID 取 `assistantId`，默认为 `dsh`。检索已有记忆时，请使用写入记忆时的身份。

### 凭证引用（推荐）

`apiKey` 支持两种提供方式。推荐使用**凭证引用**：配置里只写引用名（`apiKeyEnv`，默认 `HUAWEICLOUD_SDK_MEMORY_API_KEY`），密钥本体保存在 DSH 的凭证服务或启动环境中。引用按请求解析：通过凭证服务轮换密钥后，下一个请求立即使用新值，插件无需重启。字面量 `apiKey` 仍然可用，优先级高于引用。环境变量按以下顺序读取：宿主挂载的 `launchEnvironment` 快照（包含 Desktop 启动器捕获的值）→ 进程环境。

### 切换数据范围（spaceId / actorId）

`spaceId` 和 `actorId` 不是普通参数，它们决定**数据的存放和可见范围**。在设置页保存变更后立即生效，但只影响**后续读写**，切换前请理解影响：

- **`spaceId`**：所有会话日志和记忆都存放在该 Space 下。切换后新的读写进入新 Space；原 Space 里的会话日志与长期记忆原地保留，但当前配置下不可见——按 DSH 会话 ID 恢复旧会话会因新 Space 中无此会话而失败，长期记忆的召回和检索也只覆盖新 Space。切回原 `spaceId` 即恢复旧数据的可见性。两个 Space 之间没有数据迁移；如需迁移请使用 AgentArts 控制台的导出导入能力。
- **`actorId`/`assistantId`**（`identity.mode: static`）：新会话使用保存后的身份。若已打开会话的身份发生变化，后续写入和检索会返回冲突。切换期间返回的旧身份记忆会被丢弃。
- **`endpoint`/`authType`** 和凭证设置从下一个请求起生效。如果等待凭证或重试期间连接设置发生变化，插件会拒绝发送原请求。已发出的请求仍由原端点处理。

### 验证安装

1. 检查 DSH 的插件列表，确认 `dsh-agentarts-memory` 正在运行。若日志显示 `setup pending`，说明仍在待配置状态，请按第 1 节补齐参数。
2. 新建会话并发送消息。在记忆库中按 DSH 会话 ID 查看会话和消息，重启 DSH 后重新打开该会话。
3. 记忆库按提取策略和阈值处理符合条件的新消息。已有长期记忆时，可让模型调用 `huawei_memory_search` 验证检索。

## 配置插件

命令行用户可以编辑 `$DSH_HOME/profiles/tui/cordis.patch.yml`（默认在 `~/.dsh/profiles/tui/` 下）。将下列条目加入 YAML 列表。如果文件只有 `[]`，用下列内容替换它。如果已有相同 ID 的条目，修改其中的 `config`。保存后重启 DSH。

以下示例将提取范围限于用户消息和助手回复，并开启自动召回。

```yaml
- id: dsh-agentarts-memory
  config:
    extract:
      enabled: true
      types: [user/message, assistant/message]
    memory:
      recall:
        mode: auto
```

### 认证和部署参数

| 环境变量                               | 配置项            | 用途                                                                                         |
| -------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------- |
| `AGENTARTS_MEMORY_SPACE_ID`            | `spaceId`         | 必填，记忆库 Space ID                                                                        |
| `AGENTARTS_MEMORY_DATA_ENDPOINT`       | `endpoint`        | 必填，数据面 HTTPS 地址或域名                                                                |
| `HUAWEICLOUD_SDK_MEMORY_API_KEY`       | `apiKey`          | `authType: API_KEY` 时必填；`apiKeyEnv` 引用名（默认此变量）或字面量 `apiKey`，字面量优先    |
| `HUAWEICLOUD_SDK_REGION`               | —                 | IAM 签名区域，未设置时依次读取 `HUAWEICLOUD_REGION`、`OS_REGION_NAME`，默认 `cn-southwest-2` |
| `AGENTARTS_MEMORY_USER_ID`             | `actorId`         | 仅在 `static` 模式下指定用户                                                                 |
| `AGENTARTS_MEMORY_RERANK`              | `memory.rerank`   | 开启或关闭检索重排，默认开启                                                                 |
| `DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED` | `extract.enabled` | 开启或关闭记忆提取，默认开启                                                                 |
| `DSH_AGENTARTS_MEMORY_EXTRACT_TYPES`   | `extract.types`   | 用英文逗号分隔的事件类型                                                                     |

非空环境变量优先于对应配置项，只有 API Key 优先使用非空的 `apiKey`。开关类环境变量接受 `true`、`false`、`1` 和 `0`。

在 AgentArts 运行时使用 IAM 认证时，将 `config.authType` 设为 `IAM`，使用 HTTPS 数据面地址。插件从[运行时元数据服务](https://support.huaweicloud.com/highcode-agentarts/agentarts_10_226.html)获取临时凭据，无需提供 API Key。授权项和委托配置见[记忆库身份策略参考](https://support.huaweicloud.com/api-agentarts/Permission5_0.html)。

### 记忆提取

记忆提取默认开启，记忆库按策略从符合条件的新消息中提取记忆。将 `extract.enabled` 设为 `false` 或设置环境变量 `DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED=false` 可关闭提取。修改配置只影响之后写入的消息。

`extract.types` 可包含 `user/message`、`assistant/message`、`tool/call` 和 `tool/result`。省略时选择用户消息和助手回复，空列表 `[]` 跳过全部类型。未知类型会导致插件启动失败。**工具参数和结果可能包含敏感信息**，选择工具事件时请确认符合记忆库策略。插件自身注册的记忆工具（`huawei_memory_search`、`huawei_memory_save`）的调用与结果始终跳过提取，避免检索输出被再次当作新事实；无法确认工具来源的结果也会保留在日志中并跳过提取。具体条件见 [EXTRACTION.md](EXTRACTION.md)。

### 检索和召回

`memory.enabled` 默认为 `true`。设为 `false` 会关闭记忆工具和自动召回，不影响会话持久化和 `extract.enabled`。

| `memory.recall.mode` | 行为                                                                           |
| -------------------- | ------------------------------------------------------------------------------ |
| `tool`（默认）       | 提示模型可用检索工具，由模型决定何时检索                                       |
| `auto`               | 每轮对话开始时根据用户输入检索，将匹配的记忆加入上下文。检索失败时跳过本次召回 |
| `off`                | 关闭自动召回和记忆提示，已启用的工具仍可调用                                   |

`memory.tools.enabled` 默认为 `true`。关闭工具后，`auto` 模式仍可自动召回。检索工具 `huawei_memory_search` 返回命中总数 `total`、当前上下文已有的条数 `already_in_context` 和剩余结果 `results`。自动召回和检索都会跳过上下文中已有的同版本记忆；多行记忆按其在消息文本中的位置与摘要校验，被截断或改写的条目允许再次召回。`huawei_memory_save` 返回 `saved: false`，不会保存记忆。

自动召回、偏好读取和检索工具都只向服务端请求活跃记忆（`only_actived=true`）。服务端拒绝该条件时，插件不会放宽过滤后重试。如果你在其他地方停用了记忆，自动召回在缓存过期前仍可能使用旧结果。将 `memory.recall.cacheMs` 设为 `0` 可关闭缓存。插件不会撤回已写入对话的内容。

自动召回只用本轮接纳的用户文本生成任务查询。插件会合并空白、去重，过滤常见凭据赋值、私钥块和安装进度。长输入优先保留任务目标、结尾限制、路径和错误码。任务查询和工具查询都限制在 2,000 个 UTF-16 单元内，截断时保留完整码点。

“继续”“还是不行”等明确追问会沿用当前会话中最近一个仍可见的任务。没有可用历史、清洗后为空或新任务短于 `minQueryChars` 时，跳过任务检索。检索工具收到空白查询会返回参数错误。

在 `auto` 模式下，首次接纳用户输入时会并行读取最多 10 条长期偏好（`strategy_type=user_preference`），即使任务查询太短也会读取。偏好按更新时间排序，不要求相似度分数。对于能识别的回复语言冲突，插件只保留较新的偏好。无法判断新旧时，两条都省略。

#### 服务错误与限流

记忆召回失败不影响正常对话：自动召回失败时跳过本轮注入，不向会话注入错误文本，也不会打断对话流程。工具检索失败时返回一句简短固定的错误提示（不包含服务端原始错误信息），模型会按提示继续当前任务，而不是在同一轮反复重试。

针对搜索请求有一份进程内的短期冷却窗口，自动召回与 `huawei_memory_search` 共用：

- 收到 429 时按服务端 `Retry-After` 头暂停该范围的搜索，有效期限全部尊重（不设 60 秒上限）；缺失、无效或已过期的头按 5 秒处理。5xx 和网络中断按约 2 秒处理，冷却跳过保留原始错误类别，不会把 5xx 一律报成限流。
- 冷却按「接入地址 + Space + 用户身份」隔离：切换地址或 Space 后立即恢复，其他用户不受影响。冷却期间跳过请求（不等待、不排队、无后台重试）；冷却到期后同一范围只放行一个探测请求，探测成功（或被取消、或以请求级错误失败）即释放该范围，失败则重新进入冷却。正常运行状态下两个召回通道保持并发，旧事务的迟到完成不会释放新窗口或清除更长的并发 429。
- 400/401/403 不进入冷却：修正配置或凭据后下一次请求立即尝试。调用方取消和本地预算超时不是后端故障：不触发冷却，也不写诊断日志。
- 范围表设有上限（500 个）：容量满时优先清理已过期且没有在途探测的范围；极端情况下仍不足时按到达时间淘汰最旧的一半，此时个别仍在窗口内的范围可能被提前释放（再次失败会重新进入冷却），不会无限增长。
- 自动召回与检索的成功缓存和偏好已检查状态都按命名空间（接入地址 + Space）隔离：热切换后同一用户同一查询不会复用旧命名空间的数据；进行中的请求绑定发起时的后端：凭据尚未就绪且后端已切换时不向旧地址派发，切换前已发出的结果不会注入到切换后的会话，检索工具在返回前还会再校验一次后端是否仍然一致，陈旧结果按固定短文案丢弃。
- 自动召回失败会通过宿主日志记录一条脱敏诊断（仅含操作、错误类别、HTTP 状态码和受限格式的后端错误码），同一故障特征 60 秒内只记录一次，不打印服务端原始文案。宿主未提供日志时保持静默（不回退到控制台），宿主日志自身抛错不影响召回和检索结果。
- 检索工具支持宿主传入的取消信号（`ToolRunContext.signal`）：取消时中止网络请求，并把宿主取消的原因原样交回宿主管线（DSH 按原因身份或 AbortError 名称识别取消）；本地超时则返回一句固定的超时提示。取消或超时都不占用冷却窗口，身份解析、会话读取等不可取消的等待也受同一信号预算约束，不会卡住检索。

偏好和任务记忆合并为一条消息，且两段共享 `memory.recall.tokenBudget` 这一总上限：偏好区额度（`memory.recall.preferenceTokenBudget`，默认约 150 token，区头先扣除）不超过总预算，实际渲染的偏好文本加连接分隔符从总额度中扣减，余下才分给任务命中；余额不足时任务命中按序跳过。设为 `0` 可关闭单独的偏好读取。上下文压缩移除偏好消息或缓存过期后，下次有效输入会重新检查。`tool` 和 `off` 模式不主动加载偏好。

| 配置项                                | 默认值 | 用途                                                         |
| ------------------------------------- | ------ | ------------------------------------------------------------ |
| `memory.timeoutMs`                    | 5000   | 检索工具的超时时间（毫秒）                                   |
| `memory.recall.timeoutMs`             | 1000   | 自动召回总时限，含身份检查、历史读取、任务和偏好检索（毫秒） |
| `memory.recall.minQueryChars`         | 8      | 自动召回所需的最短查询长度                                   |
| `memory.recall.topK`                  | 5      | 自动召回的最大命中条数                                       |
| `memory.recall.minScore`              | 0.35   | 自动召回的最低匹配分数                                       |
| `memory.recall.tokenBudget`           | 600    | 单次召回注入的整体预算（估算 token 数），标题先扣除，余下分给命中内容；最小 120 |
| `memory.recall.preferenceTokenBudget` | 150    | 偏好区额度（估算 token 数，含区头；受总预算约束，两段合计不超过 tokenBudget），0 关闭偏好加载 |
| `memory.recall.cacheMs`               | 60000  | 自动召回的查询缓存时间（毫秒），0 表示每次重新查询           |

## 按会话设置用户身份

多用户宿主应将 `config.identity.mode` 设为 `provider`，在插件初始化前注册 Cordis 服务 `memoryIdentity`。此模式忽略 `actorId` 和 `AGENTARTS_MEMORY_USER_ID`。缺少服务或 `resolve` 方法时，插件启动失败。

以下示例中，`ctx` 是宿主的 Cordis 上下文，`bindings` 按 DSH 原始会话 ID 保存宿主已授权的身份。

```ts
import {
  MEMORY_IDENTITY_SERVICE,
  type MemoryIdentityProvider,
} from '@huaweicloud/dsh-agentarts-memory';

const provider: MemoryIdentityProvider = {
  async resolve(sessionId) {
    return bindings.get(sessionId);
  },
};
ctx.provide(MEMORY_IDENTITY_SERVICE, provider);
```

- 在首次检查、创建或恢复会话前提供绑定。返回值应包含非空的 `actorId`，可选的 `assistantId` 缺省时使用插件配置。为外部查询设置超时。
- 宿主负责校验调用者权限，复用会话前须重新确认归属。插件的 `list` 会列出能确认绑定的会话，宿主还需按调用者限制访问。
- 打开会话时，插件校验已存储的身份。无法解析绑定、会话缺少用户或身份不匹配时，分别返回 `SESSION_IDENTITY_UNBOUND`、`SESSION_IDENTITY_UNATTRIBUTED` 或 `SESSION_IDENTITY_CONFLICT`。
- 会话打开后，日志按打开时的身份写入。如果绑定被撤销、发生变化或查询失败，未通过身份检查的新事件会跳过提取，检索工具返回 `conflict`，自动召回跳过。检查在事件接收时发起，已排队事件沿用当时的判定结果；自动召回与检索工具在返回结果前会重新确认绑定仍然匹配，检索与上下文等待期间解绑或切换身份的结果不会返回给会话。
- 创建分支或子代理会话时，只有新 ID 的查询明确返回 `undefined` 才能继承父会话身份。再次打开派生会话前，宿主须为其自身 ID 提供绑定。

## 会话写入要求

记忆库端点需支持 `prev_seq`。多进程共用一个记忆库时，每个会话只允许一个进程写入。首次写入分支历史失败时，插件会尝试清理本次创建的会话，需要 `agentarts:memorySpace:deleteCoreSpaceSession` 权限。如果清理结果不确定，请按报错中的会话 ID 核实云端状态。会话和消息字段映射见 [CODEC.md](CODEC.md)。

## 从源码构建和测试

已取得插件包的用户可跳过此步骤。请使用满足 DSH 和仓库构建工具要求的 Node.js 版本。

在包含插件源码的 `agentarts-sdk-js` 仓库根目录运行以下命令。生成的 `.tgz` 文件位于 `packages/dsh-agentarts-memory` 下。

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm vitest run tests/unit/dsh
cd packages/dsh-agentarts-memory
pnpm pack
```
