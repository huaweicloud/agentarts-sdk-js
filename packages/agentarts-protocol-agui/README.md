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

## History (AgentArts extension)

`createAguiAgent` also mounts `GET {path}/history`. This endpoint is an AgentArts
extension, not part of the AG-UI 1.0 standard, and returns validated AG-UI
`Message` objects in the same shape used by `MESSAGES_SNAPSHOT`. A client can use
one renderer for live events and replayed history.

```http
GET /ag-ui/history?threadId=<id>&pageIdx=1&pageSize=20
Authorization: Bearer <token>
```

```json
{
  "messages": [
    { "id": "...", "role": "user", "content": "..." },
    { "id": "...", "role": "assistant", "content": "...", "toolCalls": [] }
  ],
  "pageIdx": 1,
  "pageSize": 20,
  "totalPages": 3
}
```

- `threadId` is required. `pageIdx` is 1-based and defaults to 1; `pageSize`
  defaults to 50 and accepts 1 to 1000. `totalPages` is between 1 and 10000, and
  an empty thread is one empty page.
- Pages are chronological from oldest to newest. Fetch the pages in order to
  rebuild the conversation.
- The same `authenticate` and `resolveSessionScope` checks as runs protect the
  endpoint. Transcripts are isolated by verified identity, platform session and
  `threadId`; query parameters never select an identity.
- The built-in transcript stores the server-validated conversation of runs in a
  separate storage scope, independent of the run retention window. It uses
  `storage` by default; pass `historyStorage` to give it a separate quota. A
  history write is best-effort and never changes the outcome of a run. History
  records count against the record limit of the selected storage, so give
  history its own storage when many threads must not affect run retention.
- One transcript is one storage record. `maxHistoryMessages` (default 1000) and
  `maxHistoryBytes` (default 2 MiB) drop the oldest turns when the transcript
  outgrows its budget; 0 keeps every message. Trimming keeps the newest turns
  readable instead of losing the endpoint.
- Pass `readHistory` (or its alias `history`) to read authoritative history from
  another service, such as a host session store. The callback receives the
  validated query and the verified identity/session context and returns either a
  page `{ messages, totalPages }` or the complete ordered message list for the
  thread; the protocol validates and paginates the result. A page must not
  contain more messages than the requested `pageSize`, and invalid provider
  output is rejected.
- The endpoint is read-only and does not participate in run or resume state. It
  does not provide active-run reconnect.

```ts
import { AgentArtsRuntimeContext } from '@huaweicloud/agentarts-sdk/sdk/runtime';

createAguiAgent({
  authenticate,
  execute,
  async readHistory({ threadId, pageIdx, pageSize }, ctx) {
    // ctx.principal is the verified tenant and subject.
    // ctx.session is an opaque scope hash, not the platform session id.
    const platformSessionId = AgentArtsRuntimeContext.getSessionId();
    return hostSessionStore.read(ctx.principal, platformSessionId, threadId, {
      pageIdx,
      pageSize,
    });
  },
});
```

## Replay by runId (AgentArts extension)

`createAguiAgent({ replayByRunId: true })` enables a debug-only lookup of a
retained run. The option defaults to `false`; authentication and identity/session
isolation are unchanged, so a host that wants an environment switch must read it
itself and pass this option explicitly.

```http
POST /ag-ui
Authorization: Bearer <token>

{ "runId": "..." }
```

The response is the existing snapshot stream: `RUN_STARTED`,
`MESSAGES_SNAPSHOT`, `STATE_SNAPSHOT`, then `RUN_FINISHED` or `RUN_ERROR`. The
agent's `execute` callback is not called.

- The lookup stays inside the verified identity, platform session and namespace
  that runs use. An optional `threadId` selects one thread directly; without it,
  the current scope's retained thread records are scanned, which reads every
  retained thread record and is therefore a debug-only path.
- `replayByRunId` relaxes the input requirements and the fingerprint comparison.
  When the request carries a `messages` field and its normalized fingerprint
  differs, the run is replayed and a warning is logged. With the option disabled,
  validation and `409 RUN_CONFLICT` behavior are unchanged.
- A lookup-only request (no `messages` field) whose `runId` is not retained
  returns `404 RUN_NOT_FOUND` and never starts a run. A complete `RunAgentInput`
  whose `runId` is not retained still starts a new run; an empty `messages`
  array remains part of that normal input path.
- A retained run that is still `running` returns `409 RUN_INTERRUPTED`; partial
  live output is not exposed as a replay snapshot.
- If the same `runId` is retained in several threads and no `threadId` was
  supplied, the response is `409 AMBIGUOUS_RUN` with a `threadIds` array.
- Only retained runs can be looked up (currently up to eight per thread). Evicted
  runs return `404`. This is snapshot replay, not token-level or persisted event
  replay.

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
