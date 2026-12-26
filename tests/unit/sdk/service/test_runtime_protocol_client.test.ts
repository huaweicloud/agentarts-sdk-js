import { afterEach, expect, it, vi } from 'vitest';
import {
  APIException,
  RuntimeClient,
  SignMode,
  type RunAgentInput,
  type A2aRequest,
} from '@huaweicloud/agentarts-sdk/sdk/service';

const base = 'https://gateway.example.test';
const client = new RuntimeClient({ dataEndpoint: base + '/', accessToken: 'token' });
const prefix = base + '/runtimes/demo/invocations';
const args = ['demo', 'session_1'] as const;
const input: RunAgentInput = {
  threadId: 'thread',
  runId: 'run',
  messages: [],
  tools: [],
  context: [],
};
const started = { type: 'RUN_STARTED', threadId: 'thread', runId: 'run' };
const finished = { ...started, type: 'RUN_FINISHED' };
const task = { id: 'task', contextId: 'ctx', status: { state: 'TASK_STATE_WORKING' } };
const send = {
  method: 'SendMessage',
  id: 0,
  params: {
    message: {
      role: 'ROLE_USER',
      messageId: 'm',
      contextId: 'ctx',
      taskId: 'task',
      parts: [{ text: '你好' }],
    },
  },
} satisfies A2aRequest;
const rpc = (result: unknown) => ({ jsonrpc: '2.0', id: 0, result });
const failure = {
  jsonrpc: '2.0',
  id: 0,
  error: { code: -32001, message: 'Task missing', data: { id: 'task' } },
};
const data = (event: unknown) => 'data: ' + JSON.stringify(event) + '\r\n\r\n';
const sse = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });

function serve(response: Response) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetch);
  return () => {
    const [url, init] = fetch.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    return {
      url: String(url),
      method: init?.method,
      headers: Object.fromEntries(headers.entries()),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
  };
}
function signedClient() {
  vi.stubEnv('HUAWEICLOUD_SDK_AK', 'example-ak');
  vi.stubEnv('HUAWEICLOUD_SDK_SK', 'example-sk');
  vi.stubEnv('HUAWEICLOUD_SDK_PROJECT_ID', 'example-project');
  vi.stubEnv('HUAWEICLOUD_SDK_IDP_ID', undefined);
  return new RuntimeClient({
    signMode: SignMode.V11_HMAC_SHA256,
    dataEndpoint: base,
    regionId: 'cn-southwest-2',
  });
}

async function collect<T>(events: AsyncIterable<T>) {
  const all: T[] = [];
  for await (const event of events) all.push(event);
  return all;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('discovers an authenticated card by GET and selects the endpoint once', async () => {
  const card = {
    name: 'Demo',
    version: '1',
    description: 'test',
    supportedInterfaces: [
      { url: base + '/a2a', protocolVersion: '1.0', protocolBinding: 'JSONRPC' },
    ],
  };
  const request = serve(Response.json(card));
  expect(
    await client.getA2aAgentCard(...args, {
      endpoint: 'blue',
      userId: 'user',
      bearerToken: 'override',
    }),
  ).toEqual(card);
  expect(request()).toMatchObject({
    method: 'GET',
    url: prefix + '/.well-known/agent-card.json?endpoint=blue',
    body: undefined,
    headers: {
      authorization: 'Bearer override',
      'a2a-version': '1.0',
      accept: 'application/json',
      'x-hw-agentarts-session-id': 'session_1',
      'x-hw-agentgateway-user-id': 'user',
    },
  });
});

it('sends native JSON-RPC parameters and unwraps the result without losing id zero', async () => {
  const request = serve(Response.json(rpc({ task })));
  const result = await client.invokeA2a(...args, send);
  expect(result.task?.id).toBe('task');
  expect(request()).toMatchObject({
    method: 'POST',
    url: prefix + '/a2a',
    body: { ...send, jsonrpc: '2.0' },
    headers: {
      authorization: 'Bearer token',
      'content-type': 'application/json',
      'a2a-version': '1.0',
      accept: 'application/json',
    },
  });
});

it.each(['GetTask', 'CancelTask'] as const)('keeps %s on the JSON-RPC endpoint', async (method) => {
  const request = serve(Response.json(rpc(task)));
  const body = { id: 0, method, params: { id: 'task' } };
  expect(await client.invokeA2a(...args, body)).toEqual(task);
  expect(request()).toMatchObject({
    method: 'POST',
    url: prefix + '/a2a',
    body: { jsonrpc: '2.0', ...body },
  });
});

it('maps REST bodies, path segments, tenant, query and endpoint separately', async () => {
  const options = { binding: 'HTTP+JSON', endpoint: 'blue' } as const;
  const url = prefix + '/a2a/rest';
  let request = serve(Response.json({ task }));
  expect(await client.invokeA2a(...args, send, options)).toEqual({ task });
  expect(request()).toMatchObject({
    method: 'POST',
    url: url + '/message:send?endpoint=blue',
    body: send.params,
    headers: {
      'content-type': 'application/a2a+json',
      accept: 'application/a2a+json',
      'a2a-version': '1.0',
    },
  });
  request = serve(Response.json({ ...task, id: 'a/b?' }));
  await client.invokeA2a(
    ...args,
    { method: 'GetTask', params: { tenant: 'team', id: 'a/b?', historyLength: 0 } },
    options,
  );
  expect(request()).toMatchObject({
    method: 'GET',
    url: url + '/team/tasks/a%2Fb%3F?historyLength=0&endpoint=blue',
    body: undefined,
  });
  request = serve(Response.json(task));
  await client.invokeA2a(...args, { method: 'CancelTask', params: { id: 'task' } }, options);
  expect(request()).toMatchObject({
    method: 'POST',
    url: url + '/tasks/task:cancel?endpoint=blue',
    body: undefined,
  });
  request = serve(Response.json({ tasks: [task] }));
  await client.invokeA2a(
    ...args,
    { method: 'ListTasks', params: { pageToken: 'a b', includeArtifacts: false } },
    options,
  );
  expect(request()).toMatchObject({
    method: 'GET',
    url: url + '/tasks?pageToken=a%20b&includeArtifacts=false&endpoint=blue',
  });
});

it.each(['JSONRPC', 'HTTP+JSON'] as const)(
  'streams %s messages and task subscriptions',
  async (binding) => {
    const events = [
      { task },
      {
        statusUpdate: {
          taskId: 'task',
          contextId: 'ctx',
          status: { state: 'TASK_STATE_COMPLETED' },
        },
      },
    ];
    for (const body of [
      { ...send, method: 'SendStreamingMessage' },
      { method: 'SubscribeToTask', id: 0, params: { id: 'task' } },
    ] as const) {
      const request = serve(
        sse(events.map((e) => data(binding === 'JSONRPC' ? rpc(e) : e)).join('')),
      );
      expect(await collect(await client.invokeA2a(...args, body, { binding }))).toEqual(events);
      const rest = body.method === 'SubscribeToTask' ? '/tasks/task:subscribe' : '/message:stream';
      expect(request()).toMatchObject({
        method: 'POST',
        url: prefix + (binding === 'JSONRPC' ? '/a2a' : '/a2a/rest' + rest),
        headers: { accept: 'text/event-stream', 'a2a-version': '1.0' },
      });
    }
  },
);

it('decodes AG-UI text, tools and completion over split UTF-8, CRLF and multiline data', async () => {
  const events = [
    started,
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: '你好' },
    { type: 'TOOL_CALL_START', toolCallId: 'call', toolCallName: 'search' },
    { type: 'TOOL_CALL_ARGS', toolCallId: 'call', delta: '{}' },
    { type: 'TOOL_CALL_END', toolCallId: 'call' },
    finished,
  ];
  const wire =
    ': ping\r\n\r\n' + events.map(data).join('').replace(',"delta"', ',\r\ndata: "delta"');
  const request = serve(
    sse(
      new ReadableStream({
        start(c) {
          for (const byte of new TextEncoder().encode(wire)) c.enqueue(Uint8Array.of(byte));
          c.close();
        },
      }),
    ),
  );
  const stream = await client.invokeAgui(...args, input, { endpoint: 'blue' });
  expect(await collect(stream)).toEqual(events);
  expect(request()).toMatchObject({
    method: 'POST',
    url: prefix + '/ag-ui?endpoint=blue',
    body: { ...input, protocolVersion: '1.0' },
    headers: {
      authorization: 'Bearer token',
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'x-hw-agentarts-session-id': 'session_1',
    },
  });
});

it('preserves terminal AG-UI error events and signs V11 without a bearer token', async () => {
  const signed = signedClient();
  const event = { type: 'RUN_ERROR', message: 'failed' };
  const request = serve(sse(data(event)));
  expect(await collect(await signed.invokeAgui(...args, input))).toEqual([event]);
  expect(request().headers.authorization).toMatch(/^V11-HMAC-SHA256 Credential=example-ak\//);
  await expect(signed.getA2aAgentCard(...args, { bearerToken: 'mixed' })).rejects.toThrow(/V11/);
});

it('surfaces HTTP failures as APIException, including before stream creation', async () => {
  serve(Response.json({ code: 'DENIED', message: 'denied' }, { status: 403 }));
  await expect(client.invokeAgui(...args, input)).rejects.toMatchObject({
    name: 'APIException',
    statusCode: 403,
    errorCode: 'DENIED',
  });
});

it('recognizes JSON-RPC errors in JSON, streaming setup and SSE data', async () => {
  const expected = { name: 'RuntimeProtocolError', ...failure.error };
  serve(Response.json(failure));
  await expect(client.invokeA2a(...args, send)).rejects.toMatchObject(expected);
  const stream = { ...send, method: 'SendStreamingMessage' } as const;
  serve(Response.json(failure));
  await expect(client.invokeA2a(...args, stream)).rejects.toMatchObject(expected);
  serve(sse(data(failure)));
  await expect(collect(await client.invokeA2a(...args, stream))).rejects.toMatchObject(expected);
});

it('rejects malformed replies, unmatched RPC IDs and invalid path segments', async () => {
  serve(Response.json({ ...rpc({ task }), id: 1 }));
  await expect(client.invokeA2a(...args, send)).rejects.toMatchObject({
    name: 'RuntimeProtocolError',
  });
  serve(sse('data: not-json\n\n'));
  await expect(collect(await client.invokeAgui(...args, input))).rejects.toMatchObject({
    name: 'RuntimeProtocolError',
  });
  await expect(
    client.invokeA2a(
      ...args,
      { method: 'GetTask', params: { id: '..' } },
      { binding: 'HTTP+JSON' },
    ),
  ).rejects.toThrow(TypeError);
});

it('reports premature EOF separately from HTTP and protocol failures', async () => {
  serve(sse(data(started)));
  await expect(collect(await client.invokeAgui(...args, input))).rejects.toMatchObject({
    name: 'RuntimeStreamError',
  });
  serve(sse(data(rpc({ task }))));
  await expect(
    collect(await client.invokeA2a(...args, { ...send, method: 'SendStreamingMessage' })),
  ).rejects.toMatchObject({ name: 'RuntimeStreamError' });
});

it.each(['unread', 'pending', 'break'] as const)(
  'cancels the response on %s without a terminal event',
  async (mode) => {
    const cancel = vi.fn();
    serve(
      sse(
        new ReadableStream({
          start(c) {
            if (mode === 'break') c.enqueue(new TextEncoder().encode(data(started)));
          },
          cancel,
        }),
      ),
    );
    const stream = await client.invokeAgui(...args, input);
    if (mode === 'break') {
      for await (const event of stream) {
        expect(event).toEqual(started);
        break;
      }
    } else {
      const pending = mode === 'pending' ? stream.next() : undefined;
      await stream.return(undefined);
      if (pending) expect((await pending).done).toBe(true);
    }
    expect(cancel).toHaveBeenCalledOnce();
  },
);

it('passes a seconds-based timeout to the transport', async () => {
  vi.stubGlobal(
    'fetch',
    (_: unknown, init: RequestInit) =>
      new Promise((_, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
      }),
  );
  await expect(client.getA2aAgentCard(...args, { timeout: 0.01 })).rejects.toThrow(APIException);
});

it('releases an open socket as soon as the caller receives the terminal event', async () => {
  const cancel = vi.fn();
  serve(
    sse(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(data(finished)));
        },
        cancel,
      }),
    ),
  );
  const stream = await client.invokeAgui(...args, input);
  expect((await stream.next()).value).toEqual(finished);
  expect(cancel).toHaveBeenCalledOnce();
});

it('reports a failed body read and retains the transport cause', async () => {
  const cause = new Error('connection reset');
  serve(
    sse(
      new ReadableStream({
        start(c) {
          c.error(cause);
        },
      }),
    ),
  );
  const stream = await client.invokeAgui(...args, input);
  await expect(stream.next()).rejects.toMatchObject({ name: 'RuntimeStreamError', cause });
});

it('rejects unsupported A2A operations before dispatch from untyped callers', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  // @ts-expect-error CLI input and JavaScript callers can bypass the method union.
  await expect(client.invokeA2a(...args, { method: 'Unknown', params: {} })).rejects.toThrow(
    TypeError,
  );
  expect(fetch).not.toHaveBeenCalled();
});

it('rejects malformed A2A successes and invalid AG-UI frames', async () => {
  serve(Response.json(rpc({ task, message: { messageId: 'm', role: 'ROLE_AGENT', parts: [] } })));
  await expect(client.invokeA2a(...args, send)).rejects.toMatchObject({
    name: 'RuntimeProtocolError',
  });
  serve(sse(data({ type: 'TEXT_MESSAGE_CONTENT' })));
  await expect(collect(await client.invokeAgui(...args, input))).rejects.toMatchObject({
    name: 'RuntimeProtocolError',
  });
});

it('recognizes SSE media types case-insensitively and ignores parameters', async () => {
  serve(
    new Response(data(finished), {
      headers: { 'Content-Type': 'Text/Event-Stream; charset=UTF-8' },
    }),
  );
  expect(await collect(await client.invokeAgui(...args, input))).toEqual([finished]);
});

it('rejects a lookalike content type even when the payload resembles SSE', async () => {
  serve(new Response(data(finished), { headers: { 'Content-Type': 'text/event-stream-invalid' } }));
  await expect(client.invokeAgui(...args, input)).rejects.toMatchObject({
    name: 'RuntimeProtocolError',
  });
});

it.each(['JSONRPC', 'HTTP+JSON'] as const)(
  'distinguishes %s task lists from gateway error bodies',
  async (binding) => {
    const list = { method: 'ListTasks', id: 0, params: {} } as const;
    const wrap = (body: unknown) => (binding === 'JSONRPC' ? rpc(body) : body);
    for (const body of [
      { error_code: 'DENIED', error_msg: 'not allowed' },
      { totalSize: 'bad' },
      { message: 'oops' },
    ]) {
      serve(Response.json(wrap(body)));
      await expect(client.invokeA2a(...args, list, { binding })).rejects.toMatchObject({
        name: 'RuntimeProtocolError',
      });
    }
    serve(Response.json(wrap({ tasks: [], totalSize: 0 })));
    await expect(client.invokeA2a(...args, list, { binding })).resolves.toEqual({
      tasks: [],
      totalSize: 0,
    });
  },
);

it('does not accept a terminal event from a different run as success', async () => {
  serve(sse(data(started) + data({ ...finished, runId: 'unrelated' })));
  await expect(collect(await client.invokeAgui(...args, input))).rejects.toMatchObject({
    name: 'RuntimeProtocolError',
  });
});

it('preserves A2A HTTP+JSON error details from an SSE error frame', async () => {
  const error = {
    code: 404,
    status: 'NOT_FOUND',
    message: 'gone',
    details: [{ reason: 'TaskNotFoundError' }],
  };
  serve(sse('event: error\r\n' + data({ error })));
  const stream = await client.invokeA2a(
    ...args,
    { ...send, method: 'SendStreamingMessage' },
    { binding: 'HTTP+JSON' },
  );
  await expect(stream.next()).rejects.toMatchObject({
    name: 'RuntimeProtocolError',
    code: 404,
    message: 'gone',
    data: error.details,
  });
});

for (const binding of ['JSONRPC', 'HTTP+JSON'] as const) {
  const wrap = (result: unknown) => (binding === 'JSONRPC' ? rpc(result) : result);
  const subscribe = { method: 'SubscribeToTask', id: 0, params: { id: task.id } } as const;
  const other = { ...task, id: 'other' };

  it.each(['GetTask', 'CancelTask'] as const)(
    binding + ' rejects a different task from %s even with a matching request ID',
    async (method) => {
      serve(Response.json(wrap(other)));
      const params = { id: task.id };
      const reply = client.invokeA2a(...args, { id: 0, method, params }, { binding });
      params.id = other.id; // A later caller mutation must not change the expected response.
      await expect(reply).rejects.toMatchObject({ name: 'RuntimeProtocolError' });
    },
  );

  const streamingSend = { ...send, method: 'SendStreamingMessage' } as const;
  it.each([
    ['task', { task: other }],
    ['message', { message: { ...send.params.message, taskId: other.id } }],
  ] as const)(binding + ' rejects a foreign %s when continuing a task', async (_, reply) => {
    serve(Response.json(wrap(reply)));
    await expect(client.invokeA2a(...args, send, { binding })).rejects.toMatchObject({
      name: 'RuntimeProtocolError',
    });
  });

  for (const operation of [subscribe, streamingSend]) {
    it(
      binding +
        ' ' +
        operation.method +
        ' rejects a foreign terminal event before delivery and releases the reader',
      async () => {
        const update = (taskId: string, state: string) => ({
          statusUpdate: { taskId, contextId: 'ctx', status: { state } },
        });
        const frames = [
          { task },
          update(other.id, 'TASK_STATE_COMPLETED'),
          update(task.id, 'TASK_STATE_FAILED'),
        ];
        const cancel = vi.fn();
        serve(
          sse(
            new ReadableStream({
              start(c) {
                c.enqueue(
                  new TextEncoder().encode(frames.map((frame) => data(wrap(frame))).join('')),
                );
              },
              cancel,
            }),
          ),
        );
        const stream = await client.invokeA2a(...args, operation, { binding });
        expect((await stream.next()).value).toEqual({ task });
        await expect(stream.next()).rejects.toMatchObject({ name: 'RuntimeProtocolError' });
        expect(cancel).toHaveBeenCalledOnce();
      },
    );

    it.each([
      ['task', { task: other }],
      ['message', { message: { ...send.params.message, taskId: other.id } }],
      [
        'artifact',
        {
          artifactUpdate: {
            taskId: other.id,
            contextId: 'ctx',
            artifact: { artifactId: 'a', parts: [{ text: 'other' }] },
          },
        },
      ],
    ] as const)(binding + ' ' + operation.method + ' rejects a foreign %s', async (_, frame) => {
      serve(sse(data(wrap(frame))));
      const stream = await client.invokeA2a(...args, operation, { binding });
      await expect(stream.next()).rejects.toMatchObject({ name: 'RuntimeProtocolError' });
    });
  }

  it.each(['SendMessage', 'SendStreamingMessage'] as const)(
    binding + ' snapshots the %s task before V11 signing for new and existing tasks',
    async (method) => {
      for (const taskId of [task.id, undefined, '']) {
        const message = { ...send.params.message, taskId };
        const result = {
          task: { ...task, id: taskId || 'assigned', status: { state: 'TASK_STATE_COMPLETED' } },
        };
        const request = serve(
          method === 'SendMessage' ? Response.json(wrap(result)) : sse(data(wrap(result))),
        );
        const pending = signedClient().invokeA2a(
          ...args,
          { id: 0, method, params: { message } },
          { binding },
        );
        message.taskId = other.id;
        const response = await pending;
        if ('next' in response) expect(await collect(response)).toEqual([result]);
        else expect(response).toEqual(result);
        const { body } = request();
        expect((binding === 'JSONRPC' ? body.params : body).message.taskId).toBe(taskId);
      }
    },
  );

  const update = { taskId: task.id, contextId: task.contextId };
  const chunk = { ...update, artifact: { artifactId: 'a', parts: [{ text: 'chunk' }] } };
  it.each(['append', 'lastChunk'])(
    binding + ' rejects a non-boolean %s before delivery',
    async (field) => {
      for (const bad of ['false', 0, null]) {
        serve(sse(data(wrap({ artifactUpdate: { ...chunk, [field]: bad } }))));
        const stream = await client.invokeA2a(...args, streamingSend, { binding });
        await expect(stream.next()).rejects.toMatchObject({ name: 'RuntimeProtocolError' });
      }
    },
  );

  it(binding + ' preserves omitted, false and true artifact flags', async () => {
    const frames = [
      { artifactUpdate: chunk },
      { artifactUpdate: { ...chunk, append: false, lastChunk: false } },
      { artifactUpdate: { ...chunk, append: true, lastChunk: true } },
      { statusUpdate: { ...update, status: { state: 'TASK_STATE_COMPLETED' } } },
    ];
    serve(sse(frames.map((frame) => data(wrap(frame))).join('')));
    expect(
      await collect(await client.invokeA2a(...args, streamingSend, { binding })),
    ).toStrictEqual(frames);
  });

  const badMessage = { ...send.params.message, parts: [null] };
  const badArtifact = { artifactId: 'a', parts: 42 };
  it.each([
    ['artifact parts', { artifactUpdate: { ...update, artifact: badArtifact } }],
    ['missing parts', { artifactUpdate: { ...update, artifact: { artifactId: 'a' } } }],
    ['message part', { message: badMessage }],
    [
      'status message',
      { statusUpdate: { ...update, status: { ...task.status, message: badMessage } } },
    ],
    ['task artifacts', { task: { ...task, artifacts: [badArtifact] } }],
    ['task history', { task: { ...task, history: [badMessage] } }],
  ] as const)(binding + ' rejects invalid %s before yielding a frame', async (_, frame) => {
    serve(sse(data(wrap(frame))));
    const events = await client.invokeA2a(
      ...args,
      { ...send, method: 'SendStreamingMessage' },
      { binding },
    );
    await expect(events.next()).rejects.toMatchObject({ name: 'RuntimeProtocolError' });
  });

  it(binding + ' checks nested parts in non-streaming messages and task lists', async () => {
    for (const part of [
      null,
      {},
      { text: 3 },
      { raw: false },
      { url: 2 },
      { data: null, text: 'both' },
      { text: 'a', mediaType: 42 },
    ]) {
      serve(Response.json(wrap({ message: { ...send.params.message, parts: [part] } })));
      await expect(client.invokeA2a(...args, send, { binding })).rejects.toMatchObject({
        name: 'RuntimeProtocolError',
      });
    }
    serve(
      Response.json(
        wrap({ tasks: [{ ...task, status: { ...task.status, message: badMessage } }] }),
      ),
    );
    await expect(
      client.invokeA2a(...args, { method: 'ListTasks', id: 0, params: {} }, { binding }),
    ).rejects.toMatchObject({ name: 'RuntimeProtocolError' });
  });

  it(
    binding + ' preserves valid structured, binary, URL and text parts in a subscription',
    async () => {
      const parts = [
        { data: null },
        { data: { k: [1] } },
        { raw: 'AQI=', filename: 'x' },
        { url: 'https://example.test/a' },
        { text: 'ok' },
      ];
      const artifact = { artifactId: 'a', parts };
      const frames = [
        { artifactUpdate: { ...update, artifact } },
        {
          task: {
            ...task,
            history: [{ ...send.params.message, parts }],
            artifacts: [artifact],
            status: { state: 'TASK_STATE_COMPLETED' },
          },
        },
      ];
      serve(sse(frames.map((frame) => data(wrap(frame))).join('')));
      expect(await collect(await client.invokeA2a(...args, subscribe, { binding }))).toEqual(
        frames,
      );
    },
  );
}

it('delivers AG-UI RUN_ERROR with an error extension without A2A unwrapping', async () => {
  const event = { type: 'RUN_ERROR', message: 'bad', error: { message: 'wrapped' } };
  serve(sse(data(started) + data(event)));
  expect(await collect(await client.invokeAgui(...args, input))).toEqual([started, event]);
});

it('keeps the original cancellation target on the wire while V11 signing awaits credentials', async () => {
  const request = serve(Response.json(rpc(task)));
  const params = { id: task.id };
  const result = signedClient().invokeA2a(...args, { id: 0, method: 'CancelTask', params });
  params.id = 'other';
  await expect(result).resolves.toEqual(task);
  expect(request().body.params.id).toBe(task.id);
});
