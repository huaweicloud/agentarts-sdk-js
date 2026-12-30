# AgentArts 云端会话历史查询

## 产品入口

DSH 把主动查历史和自动召回分别交给模型工具与轮前监听器。现有 `huawei_memory_search` 返回长期记忆，结果中的 `id` 是记忆记录 ID。自动召回和这个工具使用预先解析的 Actor、Assistant 搜索相关记忆。AgentArts 会话历史使用独立的 `huawei_session_history`，由同一 Cordis `tools` 服务登记并进入宿主的工具执行管线，随插件的记忆工具开关启停。

DSH 0.4.0-rc.1 的宿主历史工具按调用会话的 `header.cwd` 授权。它的 `session_event_read` 对未加载的会话会在读取窗口前列出持久化目录并加载完整日志。AgentArts 插件已经能逐条点查 Session 和分页回读 DSH 事件，因此使用其当前挂载的 `sessionPersistence` 直接完成限定范围的读取。这里的工作区匹配按宿主规范比较原始 `cwd` 字符串，跨进程和机器的会话也需具有相同的已记录规范路径。Desktop 侧栏与 SQLite 索引的预热由宿主独立管理。

## 查询和授权

1. 从 DSH 工具执行上下文取得调用会话 ID 和工作目录，用 `SessionIdentities` 取得有效的 Actor 与 Assistant。把当前 AgentArts Endpoint、Space、认证配置代次与实际凭据固定到本次调用，并核验调用者的云端 Session。
2. 收到主题时在该 Space 发一次 `POST /memories/search`，过滤活跃且 `strategy_type=summary` 的记录。认证范围由签名或 Bearer Key 和服务端策略决定，请求中的过滤条件再与有效范围取交集。
3. 校验候选的 Space、策略类型及来源。只从 `record.session_id` 读取候选 ID，并要求该记录的写入隔离维度证明它归属单个会话。记录中的身份字段若存在，也需与调用者一致。同一来源会话只处理一次。模型只收到通过校验的事件，摘要文本用于服务端向量匹配。已知会话 ID 的请求直接进入下一步。
4. 调用当前已挂载的 `stat(id)`、`open(id, 'read')`、`read(offset, length)`、`close()`。每次检查 Session 归属时都核对 Space、DSH 存储和格式、元数据 ID、工作目录、存储身份与宿主身份绑定。校验在消息窗口请求之前执行。消息使用现有 codec 解码和校验序号，拒绝与已授权会话矛盾的归属字段。模型端历史读取限定为子会话自身的事件，避免 fork 前缀来自不同工作目录。后续使用会话 ID 与 offset 继续翻页。
5. 在结果返回前复核读取权限、当前调用者及连接。请求过程中凭据引用值或 IAM 临时凭据发生变化会终止调用。超时与宿主取消适用于搜索和回读，读取句柄在成功、失败和取消时都释放。

### 搜索过滤与认证范围

AgentArts 数据面能用 Session 专用 API Key 授权当前会话的 Session 详情与消息，长期记忆还可能覆盖绑定的 Actor 或 Assistant。IAM 对搜索和 Session 详情支持 `agentarts:MemoryActorId`、`agentarts:MemorySessionId`，消息列表有独立的 API 授权项。具备搜索权限不能推出有原文读取权限，服务端受限时应由当前授权失败自然结束。 [Session Key 权限](https://support.huaweicloud.com/api-agentarts/CreateCoreSpaceSession.html) · [数据面身份授权](https://support.huaweicloud.com/api-agentarts/Permission6.html) · [消息列表](https://support.huaweicloud.com/api-agentarts/ListCoreSpaceMessages.html)

本地 memory-design 的策略契约规定，默认 `summary` 按 `session_id` 合并，产物可省略顶层 `actor_id`。搜索 API 仍对顶层字段做独立的过滤，`scope` 过滤则要求键集合与记录保存的隔离维度完全相等。因此主题查询使用一条固定的摘要类型请求，在本地校验候选声明的隔离信息和存储归属。这样能兼容有现代 `scope.session_id` 的记录及使用 `isolation_level=session` 的旧记录。搜索失败时不换凭据、不放宽过滤条件重试。 [搜索请求和响应契约](https://support.huaweicloud.com/api-agentarts/SearchCoreSpaceMemories.html)

### 读取量与结果语义

主题查询最多检查服务端返回的前 12 条命中，并尝试读取最多 3 个去重后的会话。单个窗口默认取尾部 8 个、最多读 24 个事件。点查还会发送单条消息计数探测，以复用现有持久化接口。读取请求有共同截止时间。输出对每个事件正文最多保留 1,200 个 UTF-16 单元，整次调用的事件正文最多 24,000 个 UTF-16 单元。前后分页通过 `previous_offset`、`next_offset` 和同一个 `session_id` 继续。

`no_matching_summary` 只表示摘要查询未命中，摘要可能尚未抽取、已经停用或不在当前授权范围内。命中但无法证明来源或来源不可读时报告不可读。认证、超时、限流、协议或上游服务失败走独立的错误路径。拒绝的会话 ID、摘要正文和服务端错误详情留在模型输出之外。

## 验收

- 用隔离模拟数据面覆盖同工作目录摘要命中到同 ID 原文，验证直接点读跳过摘要请求，且两个入口都没有 `GET /sessions` 列表调用。
- 覆盖不同 Actor、Assistant、Space、工作目录、会话格式和来源字段异常，以及回读时权限撤销、凭据轮换和连接切换。检查拒绝发生在不必要的消息请求之前，模型输出不包含未授权正文。
- 覆盖无摘要、候选不可读、服务错误和有界分页，使用真实 DSH 工具注册和执行入口验证接口装配。旧插件的自动召回和显式记忆检索由现有套件回归。
- DSH 0.4.0-rc.1 联调使用 Web host 的 `ctx.tools.execute`、真实 Agent 与模拟 AgentArts。由持久化写入 80 个事件，主题查询实际读取 `offset=72, limit=8`，点读实际读取 `offset=4, limit=2`。查询期间 `GET /sessions` 为 0，异工作目录的候选没有触发目标 Messages 请求，测试工作目录保持为空。
- 在真实租户验证独立的 Space API Key、Session Key 和 IAM 角色，记录跨会话摘要可见性、摘要中实际出现的归属字段、按同一凭据读取原文的结果。控制面探测在 `cn-southwest-2` 返回 HTTP 418，隔离 Space 未建立。本地模拟结果不作为这一项的实测证据。

## 合入现有插件分支

历史查询复用 `search-shape.ts` 的请求构造器，并在独立工具内解析会话来源。召回展示改动可继续使用 `search-run.ts` 和原有结果归一化。合并 `index.ts` 时，把历史工具的注册、注销、提示和提取来源名单接到现有记忆工具的生命周期。合并 `session-persistence.ts` 时保留工作区恢复后的重绑监听，并保留仅用于历史读取的额外权限检查。重新运行已有召回与工作区重绑用例及本方案的查询验收用例。
