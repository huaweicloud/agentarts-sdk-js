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

`context.interrupt(interrupts, checkpoint)` ends the run with an interrupt outcome. Resume using a new runId, the same threadId and an explicit answer for each pending interrupt. Checkpoints, state and completed snapshots survive reopening FileProtocolStorage. By default, disconnecting cancels the active run; with `detachOnDisconnect` and `attachRunning`, an in-flight run can outlive its HTTP stream and be attached again by the same threadId and runId. An interrupted execution still requires a new runId and explicit business recovery.

`callTool` emits a tool invocation, never executes untrusted client code. Frontend results return in subsequent tool messages. Application code must authorize tools, state and privileged messages. Media references are preserved without automatic URL access.

Authentication is required; identities are derived from verified credentials, not payload IDs. CORS is exact allowlist only. By default a disconnect requests cancellation and retains the shared runtime permit until cleanup really finishes; `detachOnDisconnect` decouples the execution from the HTTP stream while still retaining the permit until the run ends. Output, replay, stored data and authentication are bounded. Local persistence supports optional AES-GCM; one OS process per directory, no distributed ownership guarantee.

`createAguiAdapter()` remains the legacy text-only convenience profile and keeps its existing disconnect-cancel behavior. Use createAguiAgent for the full producer and the lifecycle controls above. Example: `pnpm --filter agentarts-protocol-example start:full` after building and configuring AGENTARTS_PROTOCOL_TOKEN. See docs/cn/sdk_user_guide/runtime_protocols.md for limits and contracts. Packages are not yet published; cloud gateway and multi-instance deployment are unverified.

## History (AgentArts extension)

`createAguiAgent` also mounts `GET {path}/history`. This endpoint is an AgentArts
extension, not part of the AG-UI 1.0 standard, and returns validated AG-UI
**events** in the same shape used by the live `POST {path}` stream. The response
keeps its historical `messages` field, but each entry is an AG-UI event object
(`RUN_STARTED`, `REASONING_*`, `TEXT_MESSAGE_*`, `TOOL_CALL_*`, `CUSTOM`,
`RUN_FINISHED`, and so on). A client can reduce the returned events with the
same AG-UI reducer it uses for live runs.

The built-in log adds a message-only `input` projection to each recorded
`RUN_STARTED`, so the AG-UI reducer can restore user messages while replaying
history. The live stream is unchanged. The projection contains `threadId`,
`runId`, the run input's `messages`, and empty `tools`/`context`; it omits
`state`, `resume` and `forwardedProps`. Reducers merge `RUN_STARTED.input.messages`
by message id, so clients that send the full conversation again do not see
duplicates. Providers returned by `readHistory` should include equivalent input
messages when history consumers need the user turns.

```http
GET /ag-ui/history?threadId=<id>&pageIdx=1&pageSize=20
Authorization: Bearer <token>
```

```json
{
  "messages": [
    {
      "type": "RUN_STARTED",
      "threadId": "...",
      "runId": "...",
      "protocolVersion": "1.0",
      "input": {
        "threadId": "...",
        "runId": "...",
        "messages": [{ "id": "...", "role": "user", "content": "..." }],
        "tools": [],
        "context": []
      }
    },
    { "type": "TEXT_MESSAGE_START", "messageId": "...", "role": "assistant" },
    { "type": "TEXT_MESSAGE_CONTENT", "messageId": "...", "delta": "..." },
    { "type": "TEXT_MESSAGE_END", "messageId": "..." },
    { "type": "RUN_FINISHED", "threadId": "...", "runId": "...", "outcome": { "type": "success" } }
  ],
  "pageIdx": 1,
  "pageSize": 20,
  "totalPages": 3
}
```

- `threadId` is required. `pageIdx` is 1-based and defaults to 1; `pageSize`
  defaults to 50 and accepts 1 to 1000. `totalPages` is between 1 and 10000, and
  an empty thread is one empty page.
- Pages are chronological from oldest to newest. `pageIdx` and `pageSize` count
  event entries, so a page can end in the middle of a run; fetch the pages in
  order and concatenate the events before replaying the stream.
- The same `authenticate` and `resolveSessionScope` checks as runs protect the
  endpoint. Event logs are isolated by verified identity, platform session and
  `threadId`; query parameters never select an identity.
- The built-in event log stores the server-validated events of each completed,
  failed or interrupted run, including the terminal `RUN_FINISHED` / `RUN_ERROR`
  event and the complete interrupt outcome. It uses a separate storage scope,
  independent of the run retention window. It uses `storage` by default; pass
  `historyStorage` to give it a separate quota. A history write is best-effort
  and never changes the outcome of a run. History records count against the
  record limit of the selected storage, so give history its own storage when
  many threads must not affect run retention.
- One event log is one storage record. `maxHistoryMessages` (default 1000, the
  number of event entries) and `maxHistoryBytes` (default 2 MiB) drop the oldest
  complete runs when the log outgrows its budget; 0 keeps every entry. The newest
  run, including its terminal event, is always kept. The recorded `RUN_STARTED`
  input projection counts toward these budgets; clients resending the whole
  conversation make trimming happen sooner. Storage also enforces its own node
  and size budget on the whole record; when a write is rejected there, the
  oldest runs are shed until it fits (down to only the newest run), so history
  keeps recording new runs instead of freezing.
- Pass `readHistory` (or its alias `history`) to read authoritative history from
  another service, such as a host session store. The callback receives the
  validated query and the verified identity/session context and returns either a
  page `{ messages, totalPages }` or the complete ordered event list for the
  thread; the protocol validates and paginates the result. A page must not
  contain more event entries than the requested `pageSize`, and invalid provider
  output is rejected.
- The endpoint is read-only and does not participate in run or resume state. It
  does not provide active-run reconnect; use the lifecycle options below for an
  active-run attach.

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

{ "threadId": "...", "runId": "..." }
```

The response is the existing snapshot stream: `RUN_STARTED`,
`MESSAGES_SNAPSHOT`, `STATE_SNAPSHOT`, then `RUN_FINISHED` or `RUN_ERROR`. The
agent's `execute` callback is not called.

- `threadId` is the storage key and remains required. The lookup stays inside the
  verified identity, platform session and namespace that runs use.
- `replayByRunId` relaxes the other input requirements and the fingerprint
  comparison. When the request carries a `messages` field and its normalized
  fingerprint differs, the run is replayed and a warning is logged. With the
  option disabled, validation and `409 RUN_CONFLICT` behavior are unchanged.
- A lookup-only request (no `messages` field) whose `runId` is not retained
  returns `404 RUN_NOT_FOUND` and never starts a run. A request missing
  `threadId` returns `400 INVALID_INPUT`. A complete `RunAgentInput` whose `runId`
  is not retained still starts a new run; an empty `messages` array remains part
  of that normal input path.
- A retained run that is still `running` returns `409 RUN_INTERRUPTED`; when
  `attachRunning` is enabled and the run is live in this process, the request
  attaches to it instead (see below).
- Only retained runs can be looked up (currently up to eight per thread). Evicted
  runs return `404`. This is snapshot replay, not token-level or persisted event
  replay.

## Detach, attach and stop (AgentArts extension)

Two opt-in options decouple an AG-UI run from the HTTP connection:

```ts
createAguiAgent({
  authenticate,
  execute,
  detachOnDisconnect: true, // default false: disconnect cancels the run
  attachRunning: true,      // default false: active run returns 409
})
```

`detachOnDisconnect` makes connection loss stop only the current SSE subscriber.
The run continues to completion (or `executionTimeoutMs`) and is stored normally.
`attachRunning` lets a request for the same `threadId` and `runId` join the live
run and replay its retained events from the start, then continue streaming. A
full AG-UI input normally must match the original normalized fingerprint; with
`replayByRunId`, a differing fingerprint on a full input is logged and the
request still attaches, just like a `{ threadId, runId }` attach target.
Attaching never calls `execute` again.

When a request cannot join the active run (attachment is disabled, or it uses a
different `runId`), the conflict response identifies that run:

```json
{ "error": "RUN_ALREADY_ACTIVE", "threadId": "t-1", "runId": "r-1" }
```

The caller can pass these identifiers to `POST {path}/stop` to cancel it. The
legacy text adapter returns the same identifiers for an active
`threadId`+`runId` request.

The live event window keeps up to 8192 events; its byte limit is the greater of
`maxOutputBytes` and 512 KiB. If an attaching client falls behind that window,
the stream reports `RUN_ERROR` with code `HISTORY_LOST` rather than silently
dropping events. Live state is per process; multi-instance deployments need
session affinity or a shared coordinator. A stored `running` record left behind
by a process crash cannot be attached or stopped in the new process; host
storage reconciliation or a new runId is required.

`POST {path}/stop` (for example `/ag-ui/stop`; a custom `path` such as
`/ag-ui/playground` yields `/ag-ui/playground/stop`) cancels one active run and
only supports cancel:

```http
POST /ag-ui/stop
Authorization: Bearer <token>
Content-Type: application/json

{ "threadId": "t-1", "runId": "r-1" }
```

An active run is cancelled and awaited before the response:
`{"request_id":"…","ok":true,"data":{"result":{"event_type":"agui.stop_result","threadId":"t-1","runId":"r-1","success":true,"outcome":{"type":"cancelled"}}}}`.
A run that exists but is not active returns HTTP 200 with `ok: false` and
`"No active run"`; an unknown run returns `404 RUN_NOT_FOUND`. The route uses the
same authentication and platform-session checks as runs. It does not cancel a
run that already ended with an interrupt and is waiting for an explicit resume.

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

## HTTP validation errors

Reviewed AG-UI input failures keep the stable `error` code and HTTP status and add
a public `message` and a bounded `detail` array:

```json
{
  "error": "INVALID_INPUT",
  "message": "Invalid AG-UI input",
  "detail": [{
    "path": ["messages", 1, "content"],
    "code": "invalid_type",
    "message": "Invalid input: expected string, received array"
  }]
}
```

`detail` entries contain only a field path, a code and a public message. Legacy
text-profile length errors also carry `limit` and `actual`. Request values,
credentials and upstream exception text are never included. The array is
truncated to eight entries and messages are capped at 200 characters. Protocol
handler failures that are not a `ProtocolHttpError` still return only
`{ "error": "INTERNAL_ERROR" }`.
