# 调用 Managed Agent 对话接口

使用 `@huaweicloud/agentarts-sdk/sdk/service` 导出的 `RuntimeClient`，可以从 Node.js 应用调用已部署的 Managed Agent。以下方法均来自 npm 包 `@huaweicloud/agentarts-sdk`。

| 调用签名 | 成功结果 |
| --- | --- |
| `invokeChat(runtimeName, sessionId, body, options?)` | 聊天事件流，可发起新一轮或回答智能体反问 |
| `invokeChatPlayground(runtimeName, sessionId, body, options?)` | 使用本次调试配置启动对话，返回同一格式的聊天事件流 |
| `invokeChatInterrupt(runtimeName, sessionId, body?, options?)` | JSON 控制结果，含 `request_id` 和 `ok` |
| `showChatHistory(runtimeName, sessionId, options?)` | 一页历史事件流 |

这些方法都需要 `await`。聊天和历史返回异步迭代器，再用 `for await` 读取 `{ id?, event, data }`。公共选项包括 `userId`、`bearerToken` 和以秒为单位的 `timeout`。

界面关闭时，可以调用聊天或历史迭代器的 `return(undefined)` 关闭当前 SSE 连接。即使 `next()` 正在等待数据，也无需等到下一条消息或心跳。要暂停或恢复同一轮对话并继续接收事件，请保持连接并调用 `invokeChatInterrupt()`。

## 连接到运行时

将环境变量 `AGENTARTS_RUNTIME_DATA_ENDPOINT` 设为智能体调用信息中的 HTTPS 网关地址，例如 `https://gateway.example.com`，SDK 会拼接完整请求路径。下例用应用自定的环境变量 `MANAGED_AGENT_TOKEN` 读取运行时 API Key 或 OAuth 访问令牌，值只含令牌本身。若运行时采用 IAM，使用 `signMode: SignMode.V11_HMAC_SHA256`、对应的 `regionId` 和 SDK 的 AK/SK 凭据配置。

```js
import { randomUUID } from 'node:crypto';
import { RuntimeClient } from '@huaweicloud/agentarts-sdk/sdk/service';

const runtimeClient = new RuntimeClient({ accessToken: process.env.MANAGED_AGENT_TOKEN });
const runtimeName = 'managed-report'; // 替换为调用信息中的完整运行时名称
const sessionId = randomUUID();      // 同一会话的追问、中断和历史复用此值
```

## 发起对话并回答反问

新一轮的请求体使用 `query`，也可传 `skills`、`project_dir`。若服务发出 `chat.ask_user_question`，保存事件 `data` 中的 `request_id` 和 `source`，本次流结束后用它们提交答案并读取新流。同一轮再次反问时，使用新问题自己的 ID。外层 SSE `id` 用于关联原轮次。

```js
async function runTurn(body) {
  let question;
  const events = await runtimeClient.invokeChat(runtimeName, sessionId, body);
  for await (const { event, data } of events) {
    if (event === 'chat.delta') process.stdout.write(data.content);
    if (event === 'chat.ask_user_question') question = data;
    if (event === 'chat.error') throw new Error(data.error ?? '对话执行失败');
  }
  return question;
}

const pending = await runTurn({ query: '请先问我需要哪种报告，再列出大纲。' });
if (pending) console.log(pending.questions);

// 在用户提交答案时调用。answers 的顺序与 questions 一致。
async function submitAnswers(pending, answers) {
  return runTurn({
    request_id: pending.request_id,
    source: pending.source,
    status: 'answered',
    answers,
  });
}
```

例如，当选项中有“周报”且用户选择了它时，调用 `await submitAnswers(pending, [{ selected_options: ['周报'] }])`。`answered` 至少提交一项回答。自由输入可用 `{ selected_options: [], custom_input: '…' }`，用户跳过时可发送 `status: 'skipped'` 并省略 `answers`。

## 用 Playground 试一组配置

调用方发送一次 `POST /runtimes/{runtime_name}/invocations/v1/chat/playground`。请求类型 `ManagedAgentPlaygroundRequest` 从 `@huaweicloud/agentarts-sdk/sdk/service` 导出。只传非空的 `query` 即可使用运行时默认配置。下面的示例为本轮指定模型、技能和可用工具。示例中的 `signedSkillUrl` 是调用方取得的、仍在有效期内的 OBS HTTPS 下载地址。

```js
const events = await client.invokeChatPlayground(runtimeName, sessionId, {
  query: '请列出工作区中的文档',
  system_prompt: '按文件名称排序，用中文回答。',
  allowed_tools: ['list_files'],
  model_config: {
    name: 'review-model',
    base_url: 'https://models.example.com/v1',
    credential_provider_name: 'model_api_key_provider',
  },
  skills: [{ obs: { name: 'code-review', obs_url: signedSkillUrl } }],
  plugins: [{ name: 'code-linter', obs_url: 'https://bucket.obs.cn-north-4.myhuaweicloud.com/plugins/code-linter.zip' }],
  tools: {
    browser: { name: 'review-browser', endpoint: 'https://browser.example.com' },
  },
});
let playgroundQuestion;
for await (const { event, data } of events) {
  if (event === 'chat.delta') process.stdout.write(data.content);
  // 仅在上游提供可展示的推理事件时触发，单独展示，避免混入最终回答。
  if (event === 'chat.reasoning') console.log('推理', data.content);
  if (event === 'chat.ask_user_question') playgroundQuestion = data;
  if (event === 'chat.error') throw new Error(data.error ?? '调试失败');
}
if (playgroundQuestion) console.log(playgroundQuestion.questions);
// 用户作答后，将原问题和收集到的 answers 交给 submitAnswers(playgroundQuestion, answers)。
```

| 配置 | 请求格式 |
| --- | --- |
| 模型 | `model_config` 是一个对象，必填 `name`、`base_url`。凭据通过 `credential_provider_name` 引用。使用模型代理时可指定 `use_model_proxy: true` 和 `credential_provider_type: 'api_key'`。 |
| 插件 | `plugins` 可省略，默认允许 0 至 10 项。每项必填 `obs_url`（8 至 16383 个字符的 HTTPS 对象直链，不能携带签名参数或访问凭据）和 `name`（真实包名，1 至 128 个字符）。可选 `id`（来源标识，1 至 128 个字符）、`description`（最多 4096 个字符）。兼容可选的 `type` 字符串。 |
| 技能 | `skills` 默认最多 50 项，每项的 `obs` 必填 `obs_url`、`name`，可选 `description`。下载地址过期后需重新获取。 |
| MCP 网关 | `tools.mcp_config` 默认最多 50 项，每项必填 `id`、`name`、`endpoint`。可附带出站身份、认证方式和 `protocol_configuration` 对象。 |
| 浏览器与代码解释器 | `tools.browser`、`tools.code_interpreter` 均可选，各自必填 `name`、`endpoint`，可选 `credential_provider_name`。 |

`allowed_tools` 默认最多 100 项。上述数量上限可由宿主通过 `playgroundLimits` 分别调整，仍需满足网关的请求限制。

迁移旧请求时，请将模型数组 `model` 替换为 `model_config`，将技能 ID 和版本替换为 OBS 技能来源，将 `tools.mcp` 替换为完整的 `tools.mcp_config` 条目，并移除 `project_dir`、`memory`。已签名的下载地址应作为临时凭据保管。

SDK 在调用时固定请求体。Adapter 在 `startPlayground` 中接收这些配置，只应用于当前轮次；收到审批问题后，可继续用原有的 `submitAnswers` 提交答案并恢复这一轮。

## 控制正在执行的一轮

在聊天流仍被读取时，从按钮回调或并行任务发出控制请求。省略请求体默认执行 `cancel`。`cancel` 和 `supplement` 都结束原流，前者清除待办，后者保留待办。`pause` 和 `resume` 暂停、继续同一次执行，原流保持打开。

```js
const result = await runtimeClient.invokeChatInterrupt(runtimeName, sessionId, { intent: 'pause' });
if (result.ok) console.log('已暂停', result.request_id);
// 用户选择继续时，使用同一个 sessionId 发送 { intent: 'resume' }。
```

## 分页读取历史

`pageIdx` 从 1 开始，省略时读取第一页，每页固定 50 条，按时间从新到旧返回。`history.message` 既承载消息，也承载本页的结束标记。使用 `total_pages` 判断是否需要另一次调用。

```js
let totalPages = 1;
for (let pageIdx = 1; pageIdx <= totalPages; pageIdx++) {
  const page = await runtimeClient.showChatHistory(runtimeName, sessionId, { pageIdx });
  for await (const { event, data } of page) {
    if (event !== 'history.message') continue;
    if (data.total_pages !== undefined) totalPages = data.total_pages;
    if (data.status === 'done') continue;
    if (data.message) console.log(data.message.role, data.message.content ?? '');
  }
}
```
