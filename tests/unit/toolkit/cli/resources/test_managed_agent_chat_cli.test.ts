import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createResourceCommand } from 'agentarts-sdk/toolkit/cli/runtime/resources';
import { console as output } from 'agentarts-sdk/toolkit/utils/common';

const endpoint = 'https://managed.example.test';
const signature = 'synthetic-obs-signature';
const obsUrl = `https://obs.example.test/skills/review.zip?Signature=${signature}`;
const common = [
  '--runtime-name',
  'managed-demo',
  '--session-id',
  'demo_1',
  '--data-endpoint',
  endpoint,
];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  process.exitCode = 0;
});

it.each([
  ['invoke-chat', 'completions', { query: 'hello' }],
  ['invoke-chat-playground', 'playground', { query: 'hello', system_prompt: 'Keep it brief' }],
  ['invoke-chat-interrupt', 'interrupt', { intent: 'pause' }],
] as const)('sends %s with bearer auth and prints the server result', async (cmd, path, body) => {
  const isStream = path !== 'interrupt';
  const result = { request_id: 'r', ok: true };
  const frames = [
    { event: 'chat.delta', data: { content: 'hi' } },
    { event: 'chat.final', data: { content: '' } },
  ];
  const response = isStream
    ? new Response(
        frames.map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`).join(''),
        {
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    : Response.json(result);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
  vi.stubGlobal('fetch', fetch);
  const print = vi.spyOn(output, 'printPlain').mockImplementation(() => undefined);
  const options = { bearerToken: 'cli-test-key', userId: 'user_1' };
  const cli = createResourceCommand().exitOverride();
  await cli.parseAsync(
    [cmd, ...common, '--body', JSON.stringify(body), '--options', JSON.stringify(options)],
    { from: 'user' },
  );
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe(`${endpoint}/runtimes/managed-demo/invocations/v1/chat/${path}`);
  expect(init?.method).toBe('POST');
  expect(JSON.parse(String(init?.body))).toEqual(body);
  const headers = new Headers(init?.headers);
  expect(headers.get('authorization')).toBe('Bearer cli-test-key');
  expect(headers.get('x-hw-agentgateway-user-id')).toBe('user_1');
  expect(headers.get('x-hw-agentarts-session-id')).toBe('demo_1');
  expect(JSON.parse(String(print.mock.calls[0]![0]))).toEqual(isStream ? frames : result);
});

it('loads Playground model, OBS and tool configuration from a request file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentarts-playground-'));
  try {
    const request = {
      runtimeName: 'managed-demo',
      sessionId: 'demo_1',
      body: {
        query: 'hello',
        skills: [{ obs: { name: 'review', obs_url: obsUrl } }],
        model_config: {
          name: 'review-model',
          base_url: 'https://models.example.test/v1',
          credential_provider_name: 'review-provider',
          use_model_proxy: false,
        },
        tools: {
          mcp_config: [
            {
              id: '550e8400-e29b-41d4-a716-446655440000',
              name: 'code-tools',
              endpoint: 'https://tools.example.test/mcp',
              protocol_configuration: { mcp: { supported_versions: ['2025-03-26'] } },
            },
          ],
          browser: { name: 'browser', endpoint: 'https://browser.example.test' },
          code_interpreter: { name: 'code', endpoint: 'https://code.example.test' },
        },
      },
      options: { bearerToken: 'cli-test-key', userId: 'user_1', timeout: 12 },
    };
    const file = join(dir, 'request.json');
    await writeFile(file, JSON.stringify(request));
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response('event: chat.final\ndata: {"content":"done"}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const print = vi.spyOn(output, 'printPlain').mockImplementation(() => undefined);
    await createResourceCommand()
      .exitOverride()
      .parseAsync(['invoke-chat-playground', '--data-endpoint', endpoint, '--request-file', file], {
        from: 'user',
      });
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual(request.body);
    expect(JSON.parse(String(print.mock.calls[0]![0]))).toEqual([
      { event: 'chat.final', data: { content: 'done' } },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const delta = { id: 'turn', event: 'chat.delta', data: { content: 'first' } };
const final = { id: 'turn', event: 'chat.final', data: { content: 'last' } };
const ask = { id: 'turn', event: 'chat.ask_user_question', data: { request_id: 'question' } };
const error = { id: 'turn', event: 'chat.error', data: { error: 'failed' } };
const keepalive = { id: 'turn', event: 'keepalive', data: { request_id: 'turn' } };
const receipt = (intent: string, success: boolean) => ({
  id: 'turn',
  event: 'chat.interrupt_result',
  data: { intent, success, message: intent },
});

it.each([
  ['invoke-chat-playground', [delta, error], 'stdout', 1],
  ['invoke-chat-playground', [delta, error], 'file', 1],
  ['invoke-chat-playground', [delta, final], 'stdout', 0],
  ['invoke-chat-playground', [delta, ask], 'stdout', 0],
  ['invoke-chat-playground', [delta], 'stdout', 1],
  ['invoke-chat-playground', [delta], 'file', 1],
  ['invoke-chat-playground', [], 'stdout', 1],
  [
    'invoke-chat-playground',
    [{ id: 'turn', event: 'web.response', data: { accepted: true } }],
    'stdout',
    1,
  ],
  ['invoke-chat-playground', [keepalive], 'stdout', 1],
  ['invoke-chat-playground', [receipt('pause', true)], 'stdout', 1],
  ['invoke-chat-playground', [receipt('resume', true)], 'stdout', 1],
  ['invoke-chat-playground', [receipt('cancel', false)], 'stdout', 1],
  ['invoke-chat-playground', [receipt('cancel', true)], 'stdout', 0],
  ['invoke-chat-playground', [receipt('supplement', true)], 'stdout', 0],
  ['invoke-chat-playground', [error, final], 'stdout', 1],
  ['invoke-chat', [delta, error], 'stdout', 0],
] as const)(
  '%s with %s preserves all frames in %s and exits %i',
  async (cmd, frames, sink, code) => {
    const sse = frames
      .map((f) => `id: ${f.id}\nevent: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`)
      .join('');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(sse, {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    );
    const print = vi.spyOn(output, 'printPlain').mockImplementation(() => undefined);
    const dir = await mkdtemp(join(tmpdir(), 'agentarts-chat-result-'));
    try {
      const file = join(dir, 'events.json');
      await createResourceCommand()
        .exitOverride()
        .parseAsync(
          [
            cmd,
            ...common,
            '--body',
            '{"query":"hi"}',
            '--options',
            '{"bearerToken":"test-token"}',
            ...(sink === 'file' ? ['--output-file', file] : []),
          ],
          { from: 'user' },
        );
      const json =
        sink === 'file' ? await readFile(file, 'utf8') : String(print.mock.calls[0]?.[0]);
      expect(JSON.parse(json)).toEqual(frames);
      expect(process.exitCode ?? 0).toBe(code);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it('reports malformed Playground JSON without printing credential fragments', async () => {
  const print = vi.spyOn(output, 'print').mockImplementation(() => undefined);
  await createResourceCommand()
    .exitOverride()
    .parseAsync(
      ['invoke-chat-playground', ...common, '--body', `{"skills":[{"obs":{"obs_url":${obsUrl}}}]}`],
      { from: 'user' },
    );
  expect(process.exitCode).toBe(1);
  expect(print.mock.calls.flat().join('')).toContain('--body must be valid JSON');
  expect(print.mock.calls.flat().join('')).not.toContain(signature);
});

it('rejects legacy Playground credentials before dispatching the CLI request', async () => {
  const legacyKey = 'old-test-credential';
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  const print = vi.spyOn(output, 'print').mockImplementation(() => undefined);
  await createResourceCommand()
    .exitOverride()
    .parseAsync(
      [
        'invoke-chat-playground',
        ...common,
        '--body',
        JSON.stringify({
          query: 'hello',
          memory: { api_key: legacyKey },
        }),
        '--options',
        '{"bearerToken":"cli-test-key"}',
      ],
      { from: 'user' },
    );
  expect(process.exitCode).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
  expect(print.mock.calls.flat().join('')).not.toContain(legacyKey);
});

it('redacts the skill download signature if an upstream error echoes it', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        Response.json(
          { message: `Failed to download ${obsUrl}, signature ${signature}` },
          { status: 400 },
        ),
      ),
  );
  const print = vi.spyOn(output, 'print').mockImplementation(() => undefined);
  await createResourceCommand()
    .exitOverride()
    .parseAsync(
      [
        'invoke-chat-playground',
        ...common,
        '--body',
        JSON.stringify({ query: 'hello', skills: [{ obs: { name: 'review', obs_url: obsUrl } }] }),
        '--options',
        JSON.stringify({ bearerToken: 'cli-test-key' }),
      ],
      { from: 'user' },
    );
  const diagnostic = print.mock.calls.flat().join('');
  expect(process.exitCode).toBe(1);
  expect(diagnostic).toContain('HTTP 400');
  expect(diagnostic).not.toContain(signature);
});

it('reports malformed request files without printing credential fragments', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentarts-playground-'));
  try {
    const file = join(dir, 'invalid.json');
    await writeFile(file, `{"body":{"skills":[{"obs":{"obs_url":${obsUrl}}}]}}`);
    const print = vi.spyOn(output, 'print').mockImplementation(() => undefined);
    await createResourceCommand()
      .exitOverride()
      .parseAsync(['invoke-chat-playground', '--request-file', file], { from: 'user' });
    const diagnostic = print.mock.calls.flat().join('');
    expect(process.exitCode).toBe(1);
    expect(diagnostic).toContain('--request-file must be valid JSON');
    expect(diagnostic).not.toContain(signature);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('requests a history page using IAM V11 and preserves the done frame in JSON output', async () => {
  vi.stubEnv('HUAWEICLOUD_SDK_AK', 'example-ak');
  vi.stubEnv('HUAWEICLOUD_SDK_SK', 'example-sk');
  vi.stubEnv('HUAWEICLOUD_SDK_PROJECT_ID', 'example-project');
  vi.stubEnv('HUAWEICLOUD_SDK_IDP_ID', undefined);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    new Response('event: history.message\ndata: {"session_id":"demo_1","status":"done"}\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }),
  );
  vi.stubGlobal('fetch', fetch);
  const print = vi.spyOn(output, 'printPlain').mockImplementation(() => undefined);
  await createResourceCommand()
    .exitOverride()
    .parseAsync(
      ['show-chat-history', ...common, '--region', 'cn-southwest-2', '--options', '{"pageIdx":2}'],
      { from: 'user' },
    );
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe(
    `${endpoint}/runtimes/managed-demo/invocations/v1/chat/history?page_idx=2`,
  );
  expect(init?.method).toBe('GET');
  const headers = new Headers(init?.headers);
  expect(headers.get('authorization')).toMatch(/^V11-HMAC-SHA256 Credential=example-ak\//);
  expect(headers.get('x-sdk-content-sha256')).toBe('UNSIGNED-PAYLOAD');
  expect(JSON.parse(String(print.mock.calls[0]![0]))).toEqual([
    { event: 'history.message', data: { session_id: 'demo_1', status: 'done' } },
  ]);
});
