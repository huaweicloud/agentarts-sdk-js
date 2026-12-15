# 调用 Managed Agent 对话接口

使用 `@huaweicloud/agentarts-sdk/sdk/service` 导出的 `RuntimeClient`，可以从 Node.js 应用调用已部署的 Managed Agent。以下方法均来自 npm 包 `@huaweicloud/agentarts-sdk`。

| 调用签名 | 成功结果 |
| --- | --- |
| `invokeChat(runtimeName, sessionId, body, options?)` | 聊天事件流，可发起新一轮或回答智能体反问 |
| `invokeChatInterrupt(runtimeName, sessionId, body?, options?)` | JSON 控制结果，含 `request_id` 和 `ok` |
| `showChatHistory(runtimeName, sessionId, options?)` | 一页历史事件流 |

三个方法都需要 `await`。聊天和历史返回异步迭代器，再用 `for await` 读取 `{ id?, event, data }`。公共选项包括 `userId`、`bearerToken` 和以秒为单位的 `timeout`。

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
