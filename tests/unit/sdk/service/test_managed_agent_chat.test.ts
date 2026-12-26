import { afterEach, describe, expect, it, vi } from 'vitest';

import { APIException, RuntimeClient, SignMode } from '@huaweicloud/agentarts-sdk/sdk/service';
import type { ManagedAgentPlaygroundRequest } from '@huaweicloud/agentarts-sdk/sdk/service';

const endpoint = 'https://runtime.example.test';
const runtime = 'managed-demo';
const session = 'conversation_1';
const chatUrl = `${endpoint}/runtimes/${runtime}/invocations/v1/chat`;
const client = new RuntimeClient({ dataEndpoint: endpoint, accessToken: 'client-token' });
const obsUrl =
  'https://obs.example.test/review.zip?AccessKeyId=example-id&Signature=one%2Ftwo%3D&x-obs-security-token=example-token&token=temporary';

function serve(response: Response) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function sse(text: string): Response {
  return new Response(text, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

function signedClient(): RuntimeClient {
  vi.stubEnv('HUAWEICLOUD_SDK_AK', 'example-ak');
  vi.stubEnv('HUAWEICLOUD_SDK_SK', 'example-sk');
  vi.stubEnv('HUAWEICLOUD_SDK_PROJECT_ID', 'example-project');
  vi.stubEnv('HUAWEICLOUD_SDK_IDP_ID', undefined);
  vi.stubEnv('HUAWEICLOUD_SDK_SECURITY_TOKEN', 'example-session-token');
  return new RuntimeClient({
    dataEndpoint: endpoint,
    signMode: SignMode.V11_HMAC_SHA256,
    regionId: 'cn-southwest-2',
  });
}

async function collect<T>(events: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const event of events) result.push(event);
  return result;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Managed Agent dialogue', () => {
  it('sends the configured chat request and decodes named events across UTF-8 byte boundaries', async () => {
    const wire = [
      ': connection ready',
      '',
      'event: web.response',
      'data:{"accepted":true}',
      '',
      'id: req-1',
      'event: chat.delta',
      'data: {"content":',
      'data: "你好"}',
      '',
      'id: req-1',
      'event: chat.final',
      'data: {"content":"","is_complete":true}',
      '',
      '',
    ].join('\r\n');
    const bytes = new TextEncoder().encode(wire);
    const response = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const fetch = serve(
      new Response(response, { headers: { 'Content-Type': 'text/event-stream' } }),
    );
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const body = { query: 'read the file', project_dir: '/work', skills: ['summary'] };
    const replies = await client.invokeChat(runtime, session, body, {
      bearerToken: 'override',
      userId: 'user_1',
      timeout: 7,
    });

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(`${chatUrl}/completions`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual(body);
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer override');
    expect(headers.get('x-hw-agentarts-session-id')).toBe(session);
    expect(headers.get('x-hw-agentgateway-user-id')).toBe('user_1');
    expect(timeout).toHaveBeenCalledWith(7000);
    expect(await collect(replies)).toEqual([
      { event: 'web.response', data: { accepted: true } },
      { id: 'req-1', event: 'chat.delta', data: { content: '你好' } },
      { id: 'req-1', event: 'chat.final', data: { content: '', is_complete: true } },
    ]);
  });

  it('sends Playground configuration as supplied and streams chat events with the turn timeout', async () => {
    const fetch = serve(sse('id: turn-1\nevent: chat.delta\ndata: {"content":"hello"}\n\n'));
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const body: ManagedAgentPlaygroundRequest = {
      query: 'review',
      system_prompt: 'Review the files',
      plugins: [{ name: 'review', obs_url: 'https://bucket.example/plugin.zip' }],
      model_config: {
        name: 'demo-model',
        base_url: 'https://model.example.test/v1',
        use_model_proxy: true,
        credential_provider_type: 'api_key',
        credential_provider_name: 'model-identity',
      },
      allowed_tools: ['read_file'],
      skills: [{ obs: { name: 'review', obs_url: obsUrl } }],
      tools: {
        mcp_config: [
          {
            id: '8a68d64e-676d-4771-989f-f9b7773b71f8',
            name: 'tools',
            endpoint: 'https://mcp.example.test',
            protocol_type: 'mcp',
            protocol_configuration: { mcp: { supported_versions: ['2025-03-26'] } },
          },
        ],
        browser: { name: 'browser', endpoint: 'https://browser.example.test' },
        code_interpreter: { name: 'code', endpoint: 'https://code.example.test' },
      },
    };
    const events = await client.invokeChatPlayground(runtime, session, body, { userId: 'tester' });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(`${chatUrl}/playground`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual(body);
    const headers = new Headers(init?.headers);
    expect(headers.get('accept')).toBe('text/event-stream');
    expect(headers.get('authorization')).toBe('Bearer client-token');
    expect(headers.get('x-hw-agentarts-session-id')).toBe(session);
    expect(headers.get('x-hw-agentgateway-user-id')).toBe('tester');
    expect(timeout).toHaveBeenCalledWith(900_000);
    expect(await collect(events)).toEqual([
      { id: 'turn-1', event: 'chat.delta', data: { content: 'hello' } },
    ]);
  });

  it('rejects signed plugin URLs before sending credentials and preserves reasoning events', async () => {
    const fetch = serve(
      sse('id: r\nevent: chat.reasoning\ndata: {"content":"Checking files"}\n\n'),
    );
    await expect(
      client.invokeChatPlayground(runtime, session, {
        query: 'test',
        plugins: [{ name: 'review', obs_url: 'https://bucket.example/p.zip?Signature=secret' }],
      }),
    ).rejects.toThrow(/unsigned HTTPS/);
    expect(fetch).not.toHaveBeenCalled();
    const events = await client.invokeChatPlayground(runtime, session, { query: 'test' });
    expect(await collect(events)).toEqual([
      { id: 'r', event: 'chat.reasoning', data: { content: 'Checking files' } },
    ]);
  });

  it('resumes a question through completions and preserves an in-band chat error', async () => {
    const fetch = serve(sse('id: req-2\nevent: chat.error\ndata: {"error":"runtime error"}\n\n'));
    const body = {
      request_id: 'req-1',
      source: 'ask_user_interrupt',
      status: 'answered',
      answers: [{ selected_options: ['Option A'] }],
    } satisfies Parameters<RuntimeClient['invokeChat']>[2];
    const events = await client.invokeChat(runtime, session, body);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(`${chatUrl}/completions`);
    expect(JSON.parse(String(init?.body))).toEqual(body);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer client-token');
    expect(await collect(events)).toEqual([
      { id: 'req-2', event: 'chat.error', data: { error: 'runtime error' } },
    ]);
  });

  it('snapshots the Playground wire body before asynchronous V11 signing', async () => {
    const signed = signedClient();
    const fetch = serve(sse('event: chat.delta\ndata: {"content":"ready"}\n\n'));
    const body = {
      query: 'test',
      model_config: { name: 'original', base_url: 'https://model.example.test' },
      tools: {
        mcp_config: [
          {
            id: '8a68d64e-676d-4771-989f-f9b7773b71f8',
            name: 'original',
            endpoint: 'https://mcp.example.test',
          },
        ],
      },
      skills: [{ obs: { name: 'original', obs_url: obsUrl } }],
      allowed_tools: ['read_file'],
    };
    const expected = JSON.stringify(body);
    const call = signed.invokeChatPlayground(runtime, session, body);
    expect(fetch).not.toHaveBeenCalled();
    body.query = 'later';
    body.model_config.name = 'later';
    body.tools.mcp_config[0]!.name = 'later';
    body.skills.length = 0;
    body.allowed_tools.push('write_file');
    expect(await collect(await call)).toEqual([
      { event: 'chat.delta', data: { content: 'ready' } },
    ]);
    const [, init] = fetch.mock.calls[0]!;
    expect(init?.body).toBe(expected);
    const headers = new Headers(init?.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('authorization')).toMatch(/^V11-HMAC-SHA256 Credential=example-ak\//);
  });

  it.each([
    { memory: { api_key: 'local-only' } },
    { model: [] },
    { project_dir: '/tmp' },
    { tools: { mcp: [] } },
    { skills: [{ skill_name: 'old' }] },
    { skills: [{ obs: { obs_url: obsUrl, name: 'review' }, version: 1 }] },
  ])('rejects a legacy Playground configuration before transport', async (body) => {
    const fetch = serve(sse(''));
    await expect(
      client.invokeChatPlayground(runtime, session, {
        query: 'test',
        ...body,
      } as ManagedAgentPlaygroundRequest),
    ).rejects.toThrow(/Playground/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['invokeChat', 'invokeChatPlayground'] as const)(
    '%s cancels its SSE reader',
    async (invoke) => {
      const cancel = vi.fn();
      const wire = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('event: chat.delta\ndata: {"content":"first"}\n\n'),
          );
        },
        cancel,
      });
      serve(new Response(wire, { headers: { 'Content-Type': 'text/event-stream' } }));
      const events = await client[invoke](runtime, session, { query: 'test' });
      for await (const event of events) {
        expect(event.event).toBe('chat.delta');
        break;
      }
      expect(cancel).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['cancel', 'supplement', 'pause', 'resume'] as const)(
    'sends interrupt intent %s and returns the result',
    async (intent) => {
      const success = intent !== 'pause';
      const result = {
        request_id: 'req-1',
        ok: success,
        data: {
          result: {
            intent,
            event_type: 'chat.interrupt_result',
            success,
            message: success ? 'Applied' : 'Task already ended',
          },
        },
      };
      const fetch = serve(Response.json(result));
      expect(await client.invokeChatInterrupt(runtime, session, { intent })).toEqual(result);
      const [url, init] = fetch.mock.calls[0]!;
      expect(String(url)).toBe(`${chatUrl}/interrupt`);
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ intent });
      expect(new Headers(init?.headers).get('x-hw-agentarts-session-id')).toBe(session);
    },
  );

  it('supports the default cancel intent without requiring a request body', async () => {
    const result = { request_id: 'req-1', ok: true };
    const fetch = serve(Response.json(result));
    expect(await client.invokeChatInterrupt(runtime, session)).toEqual(result);
    const body = fetch.mock.calls[0]![1]?.body;
    expect(body ? (JSON.parse(String(body)).intent ?? 'cancel') : 'cancel').toBe('cancel');
  });

  it('uses the same path when the gateway endpoint ends in a slash', async () => {
    const fetch = serve(Response.json({ ok: true, request_id: 'r1' }));
    const gateway = new RuntimeClient({ dataEndpoint: `${endpoint}/`, accessToken: 'token' });
    await gateway.invokeChatInterrupt(runtime, session);
    expect(String(fetch.mock.calls[0]![0])).toBe(`${chatUrl}/interrupt`);
  });

  it('rejects mixed V11 and bearer credentials before signing or sending', async () => {
    const fetch = serve(sse(''));
    const config = { dataEndpoint: endpoint, signMode: SignMode.V11_HMAC_SHA256 };
    const signed = new RuntimeClient(config);
    const mixed = new RuntimeClient({ ...config, accessToken: 'client-token' });
    await expect(
      signed.showChatHistory(runtime, session, { bearerToken: 'override' }),
    ).rejects.toThrow(/bearer.*V11/i);
    await expect(mixed.invokeChat(runtime, session, { query: 'test' })).rejects.toThrow(
      /bearer.*V11/i,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('requests a history page with signed IAM headers and preserves the completion marker', async () => {
    const signed = signedClient();
    const message = { message: { role: 'user', content: 'test' }, page_idx: 2, total_pages: 2 };
    const done = { status: 'done', page_idx: 2, total_pages: 2 };
    const fetch = serve(
      sse(
        [message, done]
          .map((data) => `id: req-1\nevent: history.message\ndata: ${JSON.stringify(data)}\n\n`)
          .join(''),
      ),
    );
    const events = await signed.showChatHistory(runtime, session, { pageIdx: 2 });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(`${chatUrl}/history?page_idx=2`);
    expect(init?.method).toBe('GET');
    expect(init?.body == null).toBe(true);
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toMatch(/^V11-HMAC-SHA256 Credential=example-ak\//);
    expect(headers.get('x-sdk-date')).toMatch(/^\d{8}T\d{6}Z$/);
    expect(headers.get('x-sdk-content-sha256')).toBe('UNSIGNED-PAYLOAD');
    expect(headers.get('x-security-token')).toBe('example-session-token');
    expect(headers.get('x-hw-agentarts-session-id')).toBe(session);
    expect(await collect(events)).toEqual(
      [message, done].map((data) => ({ id: 'req-1', event: 'history.message', data })),
    );
  });

  it.each([
    {
      code: 401,
      message: 'Authentication failed!',
      invoke: () => client.invokeChat(runtime, session, { query: 'test' }),
    },
    {
      code: 404,
      message: 'No matching policy found',
      invoke: () => client.invokeChatInterrupt(runtime, session),
    },
    {
      code: 500,
      message: 'Internal Error!',
      invoke: () => client.showChatHistory(runtime, session),
    },
  ])('propagates HTTP $code and the service error message', async ({ code, message, invoke }) => {
    serve(Response.json({ code, message }, { status: code }));
    const call = invoke();
    await expect(call).rejects.toBeInstanceOf(APIException);
    await expect(call).rejects.toMatchObject({
      statusCode: code,
      errorCode: String(code),
      errorMsg: message,
    });
    await expect(call).rejects.toThrow(String(code));
    await expect(call).rejects.toThrow(message);
  });

  it('rejects invalid runtime names, session or user IDs, and page indexes before transport', async () => {
    const fetch = serve(sse(''));
    await expect(client.invokeChat('bad/path', session, { query: 'test' })).rejects.toThrow();
    await expect(client.invokeChatInterrupt(runtime, 'invalid space')).rejects.toThrow();
    await expect(
      client.showChatHistory(runtime, session, { userId: 'invalid space' }),
    ).rejects.toThrow();
    for (const pageIdx of [0, 1.5, 10001]) {
      await expect(client.showChatHistory(runtime, session, { pageIdx })).rejects.toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('requires a Playground query before sending the request', async () => {
    const fetch = serve(sse(''));
    // JavaScript callers can supply a body without the required query.
    // @ts-expect-error The public wire type also requires query.
    await expect(client.invokeChatPlayground(runtime, session, {})).rejects.toThrow(/query/);
    for (const json of [undefined, null, { query: 42 }, { query: '' }]) {
      const body = { query: 'local', toJSON: () => json };
      await expect(client.invokeChatPlayground(runtime, session, body)).rejects.toThrow(/query/);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('captures the serialized OBS URL once, before async signing and later mutation', async () => {
    const signed = signedClient();
    let currentUrl = obsUrl;
    const toJSON = vi.fn(() => ({ name: 'review', obs_url: currentUrl }));
    const query = vi.fn(() => 'test');
    const body = {
      get query() {
        return query();
      },
      skills: [{ obs: { name: 'local', obs_url: 'local-placeholder', toJSON } }],
    };
    const fetch = serve(Response.json({ message: `Rejected ${obsUrl}.` }, { status: 400 }));
    const call = signed.invokeChatPlayground(runtime, session, body);
    currentUrl = 'https://replacement.example.test/';
    await expect(call).rejects.toMatchObject({ statusCode: 400, errorMsg: 'Rejected [REDACTED].' });
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({
      query: 'test',
      skills: [{ obs: { name: 'review', obs_url: obsUrl } }],
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(toJSON).toHaveBeenCalledTimes(1);
  });

  it.each(['json', 'text'] as const)(
    'redacts OBS URLs and credential parameters from upstream %s errors',
    async (format) => {
      const body = { query: 'test', skills: [{ obs: { obs_url: obsUrl, name: 'review' } }] };
      const message = `Rejected ${obsUrl}: one%2Ftwo%3D / one/two= / example-token / temporary.`;
      serve(
        format === 'json'
          ? Response.json(
              {
                error_code: 'INVALID_example-id',
                error_msg: message,
                code: 400,
                message: 'legacy',
              },
              { status: 400 },
            )
          : new Response(message, { status: 400 }),
      );
      const call = client.invokeChatPlayground(runtime, session, body);
      body.skills[0]!.obs.obs_url = 'https://other.example.test';
      await expect(call).rejects.toMatchObject({
        statusCode: 400,
        errorCode: format === 'json' ? 'INVALID_[REDACTED]' : '400',
        errorMsg: 'Rejected [REDACTED]: [REDACTED] / [REDACTED] / [REDACTED] / [REDACTED].',
      });
      await expect(call).rejects.not.toThrow(obsUrl);
    },
  );
});
