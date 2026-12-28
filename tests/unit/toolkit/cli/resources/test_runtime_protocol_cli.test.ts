import { afterEach, expect, it, vi } from 'vitest';
import { createResourceCommand } from 'agentarts-sdk/toolkit/cli/runtime/resources';
import { console as output } from 'agentarts-sdk/toolkit/utils/common';

afterEach(() => {
  vi.unstubAllGlobals();
  process.exitCode = 0;
});

const card = {
  name: 'demo',
  description: 'demo',
  version: '1',
  supportedInterfaces: [
    { protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: 'https://example.test/a2a' },
  ],
};
const event = { message: { messageId: 'm', role: 'ROLE_AGENT', parts: [{ text: 'ok' }] } };
const failure = { type: 'RUN_ERROR', message: 'failed' };

it.each([
  ['get-a2a-agent-card', [], '/.well-known/agent-card.json', card, 0],
  [
    'invoke-a2a',
    [
      '--request',
      JSON.stringify({
        method: 'SendStreamingMessage',
        id: 1,
        params: {
          message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'hi' }] },
        },
      }),
    ],
    '/a2a',
    [event],
    0,
  ],
  [
    'invoke-agui',
    [
      '--input',
      JSON.stringify({ runId: 'r', threadId: 't', messages: [], context: [], tools: [] }),
    ],
    '/ag-ui',
    [failure],
    1,
  ],
] as const)(
  'forwards %s and prints the protocol result',
  async (command, fields, path, expected, status) => {
    const payload = command === 'invoke-a2a' ? { jsonrpc: '2.0', id: 1, result: event } : failure;
    const response =
      command === 'get-a2a-agent-card'
        ? Response.json(card)
        : new Response('data: ' + JSON.stringify(payload) + '\n\n', {
            headers: { 'content-type': 'text/event-stream' },
          });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetch);
    const print = vi.spyOn(output, 'printPlain').mockImplementation(() => undefined);
    await createResourceCommand()
      .exitOverride()
      .parseAsync(
        [
          command,
          '--data-endpoint',
          'https://gateway.example.test',
          '--runtime-name',
          'demo',
          '--session-id',
          'session',
          ...fields,
          '--options',
          '{"bearerToken":"test","endpoint":"blue"}',
        ],
        { from: 'user' },
      );
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      'https://gateway.example.test/runtimes/demo/invocations' + path + '?endpoint=blue',
    );
    expect(JSON.parse(String(print.mock.calls[0]?.[0]))).toEqual(expected);
    expect(process.exitCode ?? 0).toBe(status);
  },
);
