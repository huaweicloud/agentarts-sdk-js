# AgentArts AG-UI protocols

Optional AG-UI 1.0 HTTP/SSE package using official core, encoder and client 1.0.5. Base SDK imports do not load this package.

```ts
import { AgentArtsRuntimeApp, FileProtocolStorage } from '@huaweicloud/agentarts-sdk/sdk/runtime';
import { createAguiAgent, EventType } from '@huaweicloud/agentarts-protocol-agui';
const runtime = new AgentArtsRuntimeApp({ maxConcurrency: 4 });
runtime.use(createAguiAgent({ authenticate, storage: new FileProtocolStorage('./.agentarts-protocol'),
  execute(input, context) {
    context.emit({ type: EventType.STATE_SNAPSHOT, snapshot: { ready: true } });
    context.emitText('Hello');
  },
}));
runtime.run();
```

The full producer accepts validated multimodal input and all standard message roles. It supports tools/results, state snapshots/patches, interrupt/resume, reasoning/activity/subagent/step/custom/raw events and official chunk expansion. Official sequencing validation and state/message reduction run before durable completion.

`context.interrupt(interrupts, checkpoint)` ends the run with an interrupt outcome. Resume using a new runId, the same threadId and an explicit answer for each pending interrupt. Checkpoints, state and completed snapshots survive reopening FileProtocolStorage. Active-run reconnect is not provided: interrupted execution requires a new runId and explicit business recovery.

`callTool` emits a tool invocation, never executes untrusted client code. Frontend results return in subsequent tool messages. Application code must authorize tools, state and privileged messages. Media references are preserved without automatic URL access.

Authentication is required; identities are derived from verified credentials, not payload IDs. CORS is exact allowlist only. Disconnect requests cancellation and retains the shared runtime permit until cleanup really finishes. Output, replay, stored data and authentication are bounded. Local persistence supports optional AES-GCM; one OS process per directory, no distributed ownership guarantee.

`createAguiAdapter()` remains the legacy text-only convenience profile. Use createAguiAgent for the full producer. Example: `pnpm --filter agentarts-protocol-example start:full` after building and configuring AGENTARTS_PROTOCOL_TOKEN. See docs/cn/sdk_user_guide/runtime_protocols.md for limits and contracts. Packages are not yet published; cloud gateway and multi-instance deployment are unverified.

## Terminal usage and public errors

With `createAguiAgent`, return an optional `usage: TokenUsage[]` alongside `result` or
`outcome`. Each entry describes a model call in this run. On interrupt, return
`{ ...context.interrupt(interrupts, checkpoint), usage }`. Report only new usage on resume.
The SDK validates the standard AG-UI fields, strips extensions, and limits the usage array to 256 KiB of JSON.

```ts
import { AguiExecutionError } from '@huaweicloud/agentarts-protocol-agui';

// Inside execute, using counts supplied by the model provider
const usage = [{ model: 'example', inputTokens: 20, outputTokens: 8, totalTokens: 28 }];
if (timedOut) {
  throw new AguiExecutionError({ code: 'PROMPT_TIMEOUT', message: 'Request timed out.', usage });
}
return { result: { done: true }, usage };
```

The code and message above are **public**. Use fixed, reviewed messages and keep upstream
exceptions, credentials and internal paths private. Codes start with an ASCII letter and
allow letters, digits, underscores, dots and hyphens (128 characters maximum). Messages
must be nonblank, with no ASCII control characters (1024 UTF-16 code units maximum).
Other exceptions produce the generic `EXECUTION_FAILED` response. Stored runs replay their
terminal event with the original usage and public failure details without rerunning the agent.

When storage is full the agent evicts older runs in the same thread first. If the failure details still exceed the budget, the agent stores a minimal failure and sends the same generic `EXECUTION_FAILED` on the live stream and replay. If storage is unavailable even for that record, the agent logs a warning and replay is not guaranteed.
