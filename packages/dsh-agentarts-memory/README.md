# AgentArts 记忆空间插件

`@huaweicloud/dsh-agentarts-memory` 将 DeepSeek Harness（DSH）的会话日志保存到华为云 AgentArts 记忆库。你可以在重启后恢复会话、列出会话或从已有会话创建分支。插件还提供长期记忆检索，支持按需开启记忆提取和自动召回。

**启用前请确认存储位置。** AgentArts 会话存储启用后，新会话日志写入云端。关闭记忆提取或检索后，插件仍会上传会话日志。本地和云端历史保留在各自的存储中，切换存储不会迁移历史会话。

## 安装和启动

使用 Node.js 20.x 时，最低版本为 20.19.0。使用更新的 Node.js 时，请选择 22.12.0 或以上版本，并满足所用 DSH 的版本要求。

准备好 DSH、记忆库的 Space ID、数据面地址和 API Key。如果多个用户共用一个 DSH 实例，请先阅读[按会话设置用户身份](#按会话设置用户身份)。

在 DSH Desktop 的 **Settings → Plugins → Add Plugin → Install third-party plugin** 中选择本地 `.tgz` 文件。使用命令行时，在 `tui` 配置中安装插件，将下面的路径替换为插件包的绝对路径。

> **必须选择 `.tgz` 包，不要填解包后的目录路径。** Web 端 **Add plugin** 弹窗的提示文字是 “local directory path”，但目录路径会被当作 `link:` 安装：依赖（`@huaweicloud/agentarts-sdk` 等）不会安装，插件显示 Not running，设置页面不会出现。填 `.tgz` 的绝对路径（如 `/absolute/path/to/huaweicloud-dsh-agentarts-memory-0.1.0.tgz`）时依赖才会装齐、插件正常运行。

```bash
dsh plugin --profile tui add /absolute/path/to/huaweicloud-dsh-agentarts-memory-0.1.0.tgz
```

安装后插件会以 `AgentArts 记忆空间`（`AgentArts Memory Space`）显示。Desktop 热安装期间继续使用现有会话存储。在 Desktop 设置页保存连接配置，然后完全退出并重新打开应用，以启用 AgentArts 会话存储。重启前可以继续打开工作区、创建会话和完成正在运行的任务。

CLI 和普通 Web profile 启用插件后会停用内置 JSONL 存储。请在启动前配好连接。看到 `setup pending` 时，补齐日志列出的参数，保存并重启 DSH。在此之前会话服务会等待，记忆工具也要等下次启动才能使用。若日志提示另一持久化服务仍占用注册，请检查是否启用了其他会话存储插件。

### Desktop 0.4.0-rc.1 本地安装包升级

1. 先结束正在运行的任务。旧版正在持有 AgentArts 会话存储时，卸载会让旧服务退出，应把它视为一次维护操作。
2. 在插件页卸载旧版。将旧安装包移到别处备份，把新版放到**原目录并沿用原文件名**。例如上次选择了 `/absolute/path/to/huaweicloud-dsh-agentarts-memory-0.1.0.tgz`，这次也应选择这个文件，避免使用浏览器自动添加 ` (1)` 的副本。
3. 安装新版并核对配置，然后完全退出并重开 Desktop。已有完整连接配置的 profile 会在新进程启动时选用 AgentArts。

如果更换了安装包路径，Desktop 可能继续执行缓存的旧代码。若已从其他路径安装并遇到 `sessionPersistence` 重复注册，请完全退出 Desktop（macOS 按 ⌘Q）后重新打开。

### Desktop 配置方法

在 Desktop 或 Web 插件管理页的 **设置** 标签页填写记忆库 ID、接入地址和认证信息。接入地址输入框中的示例不会自动保存。

标有红色星号的字段为必填项。使用 API 密钥认证时，也可以通过凭证引用提供密钥。点击密钥框中的眼睛可查看或隐藏本次输入。重新打开设置时，已保存的密钥显示为掩码，宿主不会将原文传回页面。

保存连接时按步骤验证：

1. 首次连接、切换到云端、修改目标或认证时，宿主先用候选配置读取会话列表。
2. 单独更换认证时，候选凭据还要核验每个已打开的远端会话及其消息。
3. 对能确定的每组用户和助手，宿主创建一个临时会话，写入一条固定的测试消息，核对回执和读回内容，随后删除该会话。静态身份即使没有打开的会话也会测试；provider 模式没有可确认的会话身份时只能保存后重启。测试消息设置 `skip_extract=true`，内容与用户会话无关，请为凭据授予相应的读写和删除权限。
4. 验证时限为 12 秒，清理另有短暂时限。

验证失败时页面保留输入，可以修正后重试；列表读取、已打开会话核验和临时会话的失败按步骤提示，清理异常会给出 `dsh-check-` 开头的会话 ID，可按 ID 在记忆库中排查。临时会话由验证流程直接删除；当前 DSH 0.4 下插件不支持删除已保存的用户会话。

API Key 绑定的用户和助手限定了可见数据范围，检索条件只在该范围内生效。会话列表为空也可能是权限所致。检索能返回结果只证明该范围的读取权限，不能证明写入或删除权限；写入与删除由保存连接时的临时会话验证确认。要确认长期记忆可检索，请用已知记忆验证检索工具。

Desktop 设置页的「会话存储方式」可以选择 AgentArts 或本地（JSONL）。有待重启生效的变更时，选择框下方会显示当前正在使用的存储和重启提示。切回本地时无需连接云端即可保存。如果准备卸载正在提供 AgentArts 存储的插件，先保存本地模式，重启确认本地存储已生效，再卸载插件。

选择「API 密钥」认证方式时，可直接填写 API 密钥或使用凭证引用。直接填写的密钥优先，未改动的密钥由宿主读取。首次使用或切换到自定义接入地址时，请重新填写 API 密钥，或先在宿主配置该地址，再使用凭证引用或 IAM。

在 **高级设置** 中可调整以下内容。

- **会话身份**管理用户身份、用户 ID 和助手 ID。选择「动态解析」时，宿主通过 `memoryIdentity` 服务为每个会话提供身份。
- **记忆提取**默认覆盖用户输入和助手回复。打开「允许从工具调用中提取记忆」可纳入工具参数和结果。
- **记忆召回**提供自动召回、由模型按需检索和关闭召回三种选择。匹配分数、条数、时限、缓存及上下文预算可在 profile 补丁文件中调整。

设置页会显示已有的提取范围。通过 YAML 指定的自定义组合可以继续使用，也可选择「改用对话提取」。由宿主环境变量控制的选项会标明来源，并在页面上锁定。打开页面或保存其他设置会保留原配置。

| 修改项 | 设置页保存后的行为 |
| --- | --- |
| Desktop 存储方式、接入地址、Space | 重启 DSH 后生效。切回本地可以离线保存 |
| 身份模式、静态用户、助手 | 重启后生效。仅本地校验（`provider` 需宿主已注册身份服务），不访问云端 |
| 认证方式、API Key、凭证引用名 | 当前存储和身份与拟保存配置一致且验证通过时，可以即时生效。验证用候选凭据核验所有活动会话和每个有效身份的临时会话 |
| 提取、召回、检索工具 | 即时生效，单独修改这些策略无需访问云端 |

直接编辑 profile 补丁后请重启 DSH。Desktop 的补丁文件为 `$DSH_HOME/profiles/desktop/cordis.patch.yml`，默认为 `~/.dsh/profiles/desktop/cordis.patch.yml`。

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

默认的 `static` 模式为所有会话使用同一个用户和助手。用户 ID 依次取非空的 `AGENTARTS_MEMORY_USER_ID`、`actorId` 和默认值 `dsh-user`。助手 ID 取 `assistantId`，默认为 `dsh`。会话列表、恢复、续写和派生均校验云端会话的用户与助手身份。切换身份后，原身份的会话将隐藏，恢复原身份后可再次访问。缺少可核实归属的会话也会隐藏。

### 凭证引用（推荐）

`apiKey` 支持两种提供方式。推荐使用**凭证引用**：配置里只写引用名（`apiKeyEnv`，默认 `HUAWEICLOUD_SDK_MEMORY_API_KEY`），密钥本体保存在 DSH 的凭证服务或启动环境中，按请求取值：通过凭证服务轮换后，下一个请求立即使用新值，插件无需重启。字面量 `apiKey` 仍然可用，优先级高于引用。环境变量按以下顺序读取：宿主挂载的 `launchEnvironment` 快照（包含 Desktop 启动器捕获的值）→ 进程环境。

同名引用背后的值同样按请求取值，不经过设置页的验证，也不触发认证代次变更：在凭证服务中改写值（例如指向另一个用户或另一个 Space 的密钥）后，在途请求可能继续用旧值完成，既有缓存和限流状态按原身份保留，插件无法检测或撤销这类变更。若变更会改变授权范围，只有满足条件的设置页切换（当前存储和身份与拟保存配置一致且验证通过）才经过活动会话核验；重启不校验旧的活动会话，而是丢弃旧进程的缓存与会话句柄，重新打开会话时才以新凭据访问。插件不提供引用值快照或权限比对。

### 切换数据范围（spaceId / actorId）

插件按环境覆盖和默认值解析完整配置，将存储方式、接入地址、Space、身份模式、有效用户和助手与本次启动时的值逐项比较。`provider` 模式忽略静态用户。地址仅有默认端口、尾部斜杠等写法差别时视为同一地址。改回当前值会消除重启提示。

保存新 Space 后，当前进程仍然在原 Space 读写和检索。重启后打开新 Space，原库历史留在原处。要继续原会话，请切回原 Space 并重启。先保存 Space 再修改认证，两次修改也会一起在重启后生效。

单独更换认证时，候选凭据还要能读取每个已打开的远端会话及其消息，且会话归属和日志位置必须一致（临时会话的测试见上文「Desktop 配置方法」）。多用户模式没有可确认的会话身份时，只能保存后重启。若验证后到保存完成前会话或写入状态发生变化，请按页面提示重启。生效后重新加载会话目录，后续请求使用新认证。

### 验证安装

1. 检查 DSH 的插件列表，确认 `dsh-agentarts-memory` 正在运行。若日志显示 `setup pending`，请补齐所列参数并重启宿主。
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
| `AGENTARTS_MEMORY_RERANK`              | `memory.rerank`   | 开启或关闭检索重排，默认关闭；设为 `true`/`1` 或配置 `memory.rerank: true` 开启              |
| `DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED` | `extract.enabled` | 开启或关闭记忆提取，默认开启                                                                 |
| `DSH_AGENTARTS_MEMORY_EXTRACT_TYPES`   | `extract.types`   | 用英文逗号分隔的事件类型                                                                     |

非空环境变量优先于对应配置项，只有 API Key 优先使用非空的 `apiKey`。开关类环境变量接受 `true`、`false`、`1` 和 `0`。

在 AgentArts 运行时使用 IAM 认证时，将 `config.authType` 设为 `IAM`，使用 HTTPS 数据面地址。插件从[运行时元数据服务](https://support.huaweicloud.com/highcode-agentarts/agentarts_10_226.html)获取临时凭据，无需提供 API Key。授权项和委托配置见[记忆库身份策略参考](https://support.huaweicloud.com/api-agentarts/Permission5_0.html)。

### 记忆提取

记忆提取默认开启，记忆库按策略从符合条件的新消息中提取记忆。将 `extract.enabled` 设为 `false` 或设置环境变量 `DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED=false` 可关闭提取。接收事件时确定可提取范围。写入前关闭提取或缩小类型范围会进一步限制提取。重新开启不会放开之前排队的事件。

`extract.types` 可包含 `user/message`、`assistant/message`、`tool/call` 和 `tool/result`。省略时选择用户消息和助手回复，空列表 `[]` 跳过全部类型。未知类型会导致插件启动失败。**工具参数和结果可能包含敏感信息**，选择工具事件时请确认符合记忆库策略。插件自身注册的工具（`huawei_memory_search`、`huawei_memory_save`、`huawei_session_history`）的调用与结果始终跳过提取，避免检索输出被再次当作新事实；无法确认工具来源的结果也会保留在日志中并跳过提取。具体条件见 [EXTRACTION.md](EXTRACTION.md)。

### 检索和召回

`memory.enabled` 默认为 `true`。设为 `false` 会关闭记忆工具和自动召回，不影响会话持久化和 `extract.enabled`。

| `memory.recall.mode` | 行为                                                                           |
| -------------------- | ------------------------------------------------------------------------------ |
| `tool`（默认）       | 提示模型可用检索工具，由模型决定何时检索                                       |
| `auto`               | 每轮对话开始时根据用户输入检索，将匹配的记忆加入上下文。检索失败时跳过本次召回 |
| `off`                | 关闭自动召回和记忆提示，已启用的工具仍可调用                                   |

`memory.tools.enabled` 默认为 `true`。关闭工具后，`auto` 模式仍可自动召回。检索工具 `huawei_memory_search` 返回命中总数 `total`、当前上下文已有的条数 `already_in_context` 和剩余结果 `results`。有来源会话的结果会把 `session_id` 一并带入模型上下文，模型可以用它调用 `huawei_session_history` 点读原文。自动召回和检索都会跳过上下文中已有的同版本记忆；多行记忆按其在消息文本中的位置与摘要校验，被截断或改写的条目允许再次召回。`huawei_memory_save` 返回 `saved: false`，不会保存记忆。

Desktop/Web 的聊天视图在用户消息下方显示「正在回忆」和正在检索的关键词。同一轮多次调用 `huawei_memory_search` 或 `huawei_session_history` 时，这些检索会合并到一条进度中，关键词按实际查询轮播；只按会话 ID 点读、没有主题词时不编造关键词。为便于看清，进度行在首次出现后至少驻留 1.5 秒，多个关键词时按轮播节奏延长（上限 5 秒），回合结束后立即收起；快速检索也在内存中短暂保留本轮实际查询供界面显示，不写入记忆或会话。驻留仅影响界面展示，不延迟检索、工具结果返回或上下文组装。回答结束后，实际加入本轮上下文的记忆汇总在回答操作行的「X 条记忆」文字按钮中（大脑图标，复制/点赞点踩之后、分享之前），点击弹出引用列表，没有新增引用时省略；中断且没有最终消息 ID 的回合仍在回答下方以折叠行显示。引用正文按 Markdown 渲染，过程记忆外层提取序号不进入展示；每条预览一行，悬停整行约 250ms 直接弹出宽预览卡片（对齐行首、优先在行下方，空间不足时在上方），行尾的小箭头用于展开或收起完整正文。类型与记录时间按可用字段显示，历史引用随会话回放。

自动召回、偏好读取和检索工具都只向服务端请求活跃记忆（`only_actived=true`）。服务端拒绝该条件时，插件不会放宽过滤后重试。如果你在其他地方停用了记忆，自动召回在缓存过期前仍可能使用旧结果。将 `memory.recall.cacheMs` 设为 `0` 可关闭缓存。插件不会撤回已写入对话的内容。

自动召回只用本轮接纳的用户文本生成任务查询。插件会合并空白、去重，过滤常见凭据赋值、私钥块和安装进度。自动召回、显式查询与进度展示会对识别出的用户主目录前缀、URL 凭据和命令行密钥做脱敏。会话恢复使用完整原始日志。长输入优先保留任务目标、结尾限制、路径和错误码。任务查询和工具查询都限制在 2,000 个 UTF-16 单元内，截断时保留完整码点。

“继续”“还是不行”等明确追问会沿用当前会话中最近一个仍可见的任务。没有可用历史、清洗后为空或新任务短于 `minQueryChars` 时，跳过任务检索。显式记忆和历史检索也会清洗查询，清洗后为空时返回参数错误。

在 `auto` 模式下，首次接纳用户输入时会并行读取最多 10 条长期偏好（`strategy_type=user_preference`），即使任务查询太短也会读取。偏好按更新时间排序，不要求相似度分数。对于适用条件相同、能识别的回复语言冲突，插件只保留较新的偏好。无法判断新旧时，两条都省略。

#### 服务错误与限流

记忆召回失败不影响正常对话：自动召回失败时跳过本轮注入，不向会话注入错误文本，也不会打断对话流程。工具检索失败时返回一句简短固定的错误提示（不包含服务端原始错误信息），模型会按提示继续当前任务，而不是在同一轮反复重试。

自动召回和检索工具共用按连接、认证和身份隔离的冷却窗口。遇到 429 时按 `Retry-After` 暂停请求，缺少有效值时暂停 5 秒。遇到 5xx 或网络中断时暂停约 2 秒。到期后用一次请求检查恢复情况。400、401、403、宿主取消及本地超时均可在下次操作时重试。

关闭或重新配置记忆检索时，旧设置下尚未完成的自动召回和工具检索会取消。认证设置热更新后，旧认证下的缓存、限流状态和迟到的检索结果失效。自动召回失败时宿主日志可提供脱敏诊断。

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

### 查找 AgentArts 云端会话历史

启用 AgentArts 会话存储和 `memory.tools.enabled` 后，模型可用 `huawei_session_history` 按主题找历史会话，或用已知的会话 ID 点读。两种调用分别为 `{"query":"上次讨论的队列限制"}` 和 `{"session_id":"…","offset":32,"limit":8}`。初次默认读取尾部 8 个事件，每个窗口最多 24 个原始事件；返回的序号和前后分页位置均为原始事件位置，跳过的内部事件也计入扫描，所以纯控制事件的窗口可能没有事件，但仍可凭前后分页位置继续翻页。窗口只投影对话正文：用户本人输入（不含注入的召回或上下文）、助手正文（不含推理和流式记录）、工具调用名称与参数、工具结果正文（跳过可识别的插件记忆工具调用和结果，省略私有元数据和错误详情），系统提示、请求头、标题或尝试记录等控制事件及无正文事件会被跳过。长事件按单条上限和总输出预算截断，仅当预算截断文本或提前停止时才标记截断。

历史工具可用时，自动召回和显式搜索会在条目中标注有效的来源会话 ID，模型可据此点读原文。注入时来源标记计入同一预算。

主题查询用当前连接的凭据，以调用会话的 `actor_id` 搜索活跃的 `summary` 记忆。凭据和服务端策略决定可见范围。工具只从顶层 `record.actor_id` 与调用会话一致的记录取得 `record.session_id`，随后核验来源 Session 的读取权限。已知 ID 可以直接进入原始事件的读取路径。参见 [搜索记忆](https://support.huaweicloud.com/api-agentarts/SearchCoreSpaceMemories.html) 和 [数据面 IAM 授权](https://support.huaweicloud.com/api-agentarts/Permission6.html)。

历史读取要求来源在当前工作目录内、属于同一 Actor 和 Assistant，且当前凭据可读其 DSH 会话与消息。Session 专用 API Key 即使能查到相关长期记忆，原始消息权限仍限于它绑定的会话。工具按调用会话的固定身份核对云端来源，历史会话无需在宿主保留活动绑定。查询期间凭据、连接或调用会话发生变化时，丢弃尚未返回的结果。返回内容来自已校验的原始事件；摘要仅用于定位。fork 只从子会话自身的事件开始返回。参见 [Session Key 权限](https://support.huaweicloud.com/api-agentarts/CreateCoreSpaceSession.html)。

无摘要匹配、来源会话不可读、上游服务失败会分别报告。新会话、未抽取摘要的旧会话或摘要尚未可检索的会话，仍可凭 ID 尝试点读。这条工具调用只使用摘要检索、会话点查和有界消息读取。宿主的侧栏列表与后台索引维护各自按原有入口运行。

#### 会话存储故障提示（侧栏）

会话目录读取或新会话创建失败时，插件在侧栏「新建会话」旁显示一条简短的固定文案（按失败类型选择，不包含服务端原始错误信息）。目录故障附带「重试」按钮，收起侧栏时提示压缩为一个警示标记：键盘或点击可以查看原因，目录故障的标记同时就是那次「重试」；创建故障的标记只读原因，不会自动重新发送创建。所有者专用路由 `GET /api/dsh-agentarts-memory/status` 在故障期间额外返回 `list` / `create` 固定代码（`auth`、`unavailable`、`rate-limit`），无故障时不返回这些字段；宿主日志（`AgentArts session listing failed`）仅在该部署配置了运行期日志导出时才可查，默认 Web/CLI 没有。

列表失败时侧栏可能暂时不显示历史会话，但不阻断工作区启动（返回部分或空列表），也不会自动回退到本地存储；恢复依靠列表「重试」（一次刷新加立即复查），更换有效凭证等修复后，下一次成功操作或认证切换会自动清除提示。创建故障的说明按钮不会自动重放创建，新会话仍按用户自己的操作重新发起。本地（JSONL）存储模式不显示该提示。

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
- 一个 DSH 会话 ID 对应固定的用户和助手。切换用户或助手时请创建新会话。宿主负责控制调用者对会话及列表的访问，AgentArts 根据请求凭据校验数据权限。
- 首次创建或打开会话时，插件解析身份。恢复会话时还会核对云端归属。无法解析绑定、会话缺少用户或身份不匹配时，分别返回 `SESSION_IDENTITY_UNBOUND`、`SESSION_IDENTITY_UNATTRIBUTED` 或 `SESSION_IDENTITY_CONFLICT`。
- 同一会话的读写句柄共享身份。写入、[提取](EXTRACTION.md)、检索、自动召回和凭据轮换均复用该身份。修改或撤销宿主绑定不会中断这些操作。最后一个句柄关闭后，插件释放身份，再次打开时重新解析。
- 没有活动句柄时，检索和自动召回在每次调用开始时解析一次身份。解析失败时，检索工具返回 `conflict`，自动召回跳过。
- 创建分支或子代理会话时，只有新 ID 的查询明确返回 `undefined` 才能继承父会话身份。再次打开派生会话前，宿主须为其自身 ID 提供绑定。

## 会话写入要求

记忆库端点需支持 `prev_seq`。多进程共用一个记忆库时，每个会话只允许一个进程写入。首次写入分支历史失败时，插件会尝试清理本次创建的会话，需要 `agentarts:memorySpace:deleteCoreSpaceSession` 权限。清理结果不确定时，请按报错中的会话 ID 核实云端状态。

普通写入按会话排队，空闲时等待约 10 毫秒合并请求。每批最多 100 条、2 MiB。每个会话最多接受 2048 条、16 MiB 的待确认事件，达到任一上限后拒绝更多写入。网络故障或凭据失效时，队列保留未确认批次。更换凭据时会先核对原位置，已提交的批次核对内容，尚未提交的批次沿用原位置、幂等键和编码重发。位置或内容无法确认时，先核实服务端记录再恢复写入。

退出前请等待会话刷新成功。队列仅在内存中，进程异常退出时，尚未提交的事件可能丢失。队列上限只约束已接收的普通写入，无法保证从故障开始最多丢失多少事件。会话和消息映射见 [CODEC.md](CODEC.md)。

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
