---
"@huaweicloud/agentarts-sdk": minor
---

新增运行时上下文的项目/工作区/渠道标识提取：`AgentArtsRuntimeContext` 增加
`getProjectId()` / `getWorkspaceId()` / `getChannelId()`（含对应 set 与 clear），
`AgentArtsRuntimeApp` 会从 `x-hw-agentarts-project-id`、`x-hw-agentarts-workspace-id`、
`x-hw-agentarts-channel-id` 三个网关请求头提取并写入上下文。