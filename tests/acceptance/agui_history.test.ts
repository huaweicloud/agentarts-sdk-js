import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import {
  AgentArtsRuntimeApp, FileProtocolStorage,
  type ProtocolStorage,
} from 'agentarts-sdk/sdk/runtime';
import {
  EventType, createAguiAgent, type AguiAgentOptions, type Message,
} from '../../packages/agentarts-protocol-agui/src/index.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const authenticate = ({ headers }: { headers: Readonly<Record<string, unknown>> }) =>
  headers.authorization === 'Bearer alice'
    ? { tenantId: 'tenant', subject: 'alice' }
    : headers.authorization === 'Bearer bob'
      ? { tenantId: 'tenant', subject: 'bob' }
      : null;

async function aguiServer(
  execute: AguiAgentOptions['execute'],
  options: Partial<AguiAgentOptions> = {},
) {
  const app = new AgentArtsRuntimeApp();
  app.use(createAguiAgent({ authenticate, execute, ...options }));
  const server = app.run('127.0.0.1', 0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ag-ui`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.shutdown();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanup.push(close);
  return { base, app, close };
}

async function events(response: globalThis.Response) {
  expect(response.status).toBe(200);
  return (await response.text())
    .split('\n\n')
    .filter((frame) => frame.startsWith('data:'))
    .map((frame) => JSON.parse(frame.slice(5).trim()));
}

function postRun(
  base: string,
  runId: string,
  messages: unknown[],
  options: { threadId?: string; tools?: unknown[]; headers?: Record<string, string> } = {},
) {
  const { threadId = 'thread', tools = [], headers = {} } = options;
  return fetch(base, {
    method: 'POST',
    headers: {
      authorization: 'Bearer alice',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({ threadId, runId, messages, tools }),
    signal: AbortSignal.timeout(5000),
  });
}

function history(
  base: string,
  query: Record<string, string>,
  options: { headers?: Record<string, string> } = {},
) {
  return fetch(`${base}/history?${new URLSearchParams(query)}`, {
    headers: { authorization: 'Bearer alice', ...options.headers },
    signal: AbortSignal.timeout(5000),
  });
}

async function historyBody(response: globalThis.Response) {
  expect(response.status).toBe(200);
  return (await response.json()) as {
    messages: Array<{ id: string; role: string; content?: unknown; toolCalls?: unknown[]; toolCallId?: string }>;
    pageIdx: number;
    pageSize: number;
    totalPages: number;
  };
}

const user = (id: string, content: string) => ({ id, role: 'user', content });

it('replays the server transcript for a new client, including only the newest message per run', async () => {
  const { base } = await aguiServer((input, context) => {
    const last = input.messages.at(-1);
    const content = last && 'content' in last && typeof last.content === 'string' ? last.content : '';
    context.emitText(`echo:${content}`);
  });

  await events(await postRun(base, 'run-1', [user('u1', 'first')]));
  // A client may send only the newest user message. Earlier turns still come
  // from the server transcript rather than from this request.
  await events(await postRun(base, 'run-2', [user('u2', 'second')]));

  const response = await history(base, { threadId: 'thread' });
  expect(response.headers.get('content-type')).toContain('application/json');
  const body = await historyBody(response);
  expect(body).toMatchObject({ pageIdx: 1, pageSize: 50, totalPages: 1 });
  expect(body.messages.map(({ role, content }) => [role, content])).toEqual([
    ['user', 'first'],
    ['assistant', 'echo:first'],
    ['user', 'second'],
    ['assistant', 'echo:second'],
  ]);
  for (const message of body.messages) expect(typeof message.id).toBe('string');
});

it('keeps history beyond run retention and pages it from oldest to newest', async () => {
  const { base } = await aguiServer((_input, context) => {
    context.emitText('answer');
  });
  for (let index = 1; index <= 10; index += 1) {
    await events(await postRun(base, `run-${index}`, [user(`u${index}`, `question ${index}`)]));
  }

  const first = await historyBody(await history(base, { threadId: 'thread', pageIdx: '1', pageSize: '4' }));
  expect(first.totalPages).toBe(5);
  expect(first.messages.map(({ role, content }) => [role, content])).toEqual([
    ['user', 'question 1'],
    ['assistant', 'answer'],
    ['user', 'question 2'],
    ['assistant', 'answer'],
  ]);

  const last = await historyBody(await history(base, { threadId: 'thread', pageIdx: '5', pageSize: '4' }));
  expect(last.messages.map(({ role, content }) => [role, content])).toEqual([
    ['user', 'question 9'],
    ['assistant', 'answer'],
    ['user', 'question 10'],
    ['assistant', 'answer'],
  ]);

  const beyond = await historyBody(await history(base, { threadId: 'thread', pageIdx: '6', pageSize: '4' }));
  expect(beyond).toMatchObject({ pageIdx: 6, pageSize: 4, totalPages: 5, messages: [] });

  const all = await historyBody(await history(base, { threadId: 'thread', pageIdx: '1', pageSize: '100' }));
  expect(all.messages).toHaveLength(20);
});

it('returns one empty page before any run and enforces history request validation', async () => {
  const { base } = await aguiServer(() => {});

  const unauthenticated = await fetch(`${base}/history?threadId=thread`, {
    signal: AbortSignal.timeout(5000),
  });
  expect(unauthenticated.status).toBe(401);
  expect(await unauthenticated.json()).toMatchObject({ error: 'UNAUTHENTICATED' });

  expect(await historyBody(await history(base, { threadId: 'thread' }))).toMatchObject({
    messages: [], pageIdx: 1, pageSize: 50, totalPages: 1,
  });

  for (const query of [
    {},
    { threadId: 'thread', pageIdx: '0' },
    { threadId: 'thread', pageIdx: '10001' },
    { threadId: 'thread', pageIdx: 'x' },
    { threadId: 'thread', pageSize: '0' },
    { threadId: 'thread', pageSize: '1001' },
  ] as Array<Record<string, string>>) {
    const response = await history(base, query);
    expect(response.status).toBe(400);
  }
  expect((await history(base, { threadId: 'thread', pageIdx: '0' })).status).toBe(400);
  expect(await (await history(base, { threadId: 'thread', pageIdx: '0' })).json()).toMatchObject({ error: 'INVALID_PAGE' });
  expect(await (await history(base, { threadId: 'thread', pageSize: '0' })).json()).toMatchObject({ error: 'INVALID_PAGE_SIZE' });

  const duplicate = await fetch(`${base}/history?threadId=thread&pageIdx=1&pageIdx=2`, {
    headers: { authorization: 'Bearer alice' },
    signal: AbortSignal.timeout(5000),
  });
  expect(duplicate.status).toBe(400);

  const wrongMethod = await fetch(`${base}/history`, {
    method: 'POST',
    headers: { authorization: 'Bearer alice', 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(5000),
  });
  expect(wrongMethod.status).toBe(405);

  const runGet = await fetch(base, {
    headers: { authorization: 'Bearer alice' },
    signal: AbortSignal.timeout(5000),
  });
  expect(runGet.status).toBe(405);
});

it('isolates history by verified principal, thread and platform session', async () => {
  const { base } = await aguiServer(
    (input, context) => {
      const last = input.messages.at(-1);
      context.emitText(last && 'content' in last && typeof last.content === 'string' ? last.content : '');
    },
    {
      extraAllowedHeaders: ['x-test-session'],
      resolveSessionScope: ({ headers }) =>
        typeof headers['x-test-session'] === 'string' ? headers['x-test-session'] : undefined,
    },
  );

  await events(await postRun(base, 'alice-run', [user('a1', 'alice secret')], {
    headers: { 'x-test-session': 'session-a' },
  }));
  await events(await postRun(base, 'bob-run', [user('b1', 'bob secret')], {
    headers: { authorization: 'Bearer bob', 'x-test-session': 'session-a' },
  }));

  const alice = await historyBody(await history(base, { threadId: 'thread' }, {
    headers: { 'x-test-session': 'session-a' },
  }));
  expect(alice.messages.map(({ content }) => content)).toEqual(['alice secret', 'alice secret']);

  const bob = await historyBody(await history(base, { threadId: 'thread' }, {
    headers: { authorization: 'Bearer bob', 'x-test-session': 'session-a' },
  }));
  expect(bob.messages.map(({ content }) => content)).toEqual(['bob secret', 'bob secret']);

  const otherSession = await historyBody(await history(base, { threadId: 'thread' }, {
    headers: { 'x-test-session': 'session-b' },
  }));
  expect(otherSession.messages).toEqual([]);

  const otherThread = await historyBody(await history(base, { threadId: 'other' }, {
    headers: { 'x-test-session': 'session-a' },
  }));
  expect(otherThread.messages).toEqual([]);
});

it('includes server tool calls, tool results and reasoning in history', async () => {
  const { base } = await aguiServer((_input, context) => {
    context.emit({ type: EventType.REASONING_START, messageId: 'reasoning-1' });
    context.emit({ type: EventType.REASONING_MESSAGE_START, role: 'reasoning', messageId: 'reasoning-1' });
    context.emit({ type: EventType.REASONING_MESSAGE_CONTENT, messageId: 'reasoning-1', delta: 'thinking' });
    context.emit({ type: EventType.REASONING_MESSAGE_END, messageId: 'reasoning-1' });
    context.emit({ type: EventType.REASONING_END, messageId: 'reasoning-1' });
    const id = context.callTool('lookup', { query: 'x' });
    context.toolResult(id, 'tool answer');
    context.emitText('final answer');
  });

  await events(await postRun(base, 'run-1', [user('u1', 'question')], {
    tools: [{ name: 'lookup', description: 'Look something up', parameters: {} }],
  }));
  const body = await historyBody(await history(base, { threadId: 'thread' }));
  expect(body.messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'reasoning', content: 'thinking' }),
    expect.objectContaining({ role: 'assistant', toolCalls: [expect.objectContaining({
      function: expect.objectContaining({ name: 'lookup' }),
    })] }),
    expect.objectContaining({ role: 'tool', content: 'tool answer' }),
    expect.objectContaining({ role: 'assistant', content: 'final answer' }),
  ]));
});

it('uses a server-authoritative history provider and paginates a complete list', async () => {
  const seen: Array<{ query: unknown; context: unknown }> = [];
  const messages: Message[] = Array.from({ length: 5 }, (_, index) => (
    index % 2 === 0
      ? { id: `m${index}`, role: 'user', content: `message ${index}` }
      : { id: `m${index}`, role: 'assistant', content: `message ${index}` }
  ));
  const { base } = await aguiServer(() => {}, {
    readHistory(query, context) {
      seen.push({ query, context });
      return messages;
    },
  });

  const body = await historyBody(await history(base, { threadId: 'thread', pageIdx: '2', pageSize: '2' }));
  expect(body).toMatchObject({ pageIdx: 2, pageSize: 2, totalPages: 3 });
  expect(body.messages.map(({ id }) => id)).toEqual(['m2', 'm3']);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.query).toEqual({ threadId: 'thread', pageIdx: 2, pageSize: 2 });
  expect(seen[0]!.context).toMatchObject({ principal: { tenantId: 'tenant', subject: 'alice' } });
});

it('rejects invalid provider history without exposing provider details', async () => {
  const { base } = await aguiServer(() => {}, {
    readHistory: () => ({ messages: [{ id: 'missing-role' }], totalPages: 1 }) as never,
  });
  const response = await history(base, { threadId: 'thread' });
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ error: 'INVALID_HISTORY' });
});

it('allows browser preflight for history only with GET', async () => {
  const { base } = await aguiServer(() => {}, { allowedOrigins: ['https://app.example'] });
  const preflight = (path: string, method: string) => fetch(base + path, {
    method: 'OPTIONS',
    headers: {
      origin: 'https://app.example',
      'access-control-request-method': method,
      'access-control-request-headers': 'authorization, content-type',
    },
    signal: AbortSignal.timeout(5000),
  });

  const allowed = await preflight('/history', 'GET');
  expect(allowed.status).toBe(204);
  expect(allowed.headers.get('access-control-allow-origin')).toBe('https://app.example');
  expect(allowed.headers.get('access-control-allow-methods')).toBe('GET');

  expect((await preflight('/history', 'POST')).status).toBe(403);
  expect((await preflight('', 'GET')).status).toBe(403);
});

it('trims the oldest turns when the transcript outgrows its retention budget', async () => {
  const { base } = await aguiServer((_input, context) => {
    context.emitText('answer');
  }, { maxHistoryMessages: 3 });

  for (let index = 1; index <= 4; index += 1) {
    await events(await postRun(base, `run-${index}`, [user(`u${index}`, `question ${index}`)]));
  }

  const body = await historyBody(await history(base, { threadId: 'thread' }));
  // The trimmed transcript starts at a user turn, so no reply is orphaned.
  expect(body.messages.map(({ content }) => content)).toEqual([
    'question 4',
    'answer',
  ]);
});

it('keeps the newest turns when a client resends the full conversation after trimming', async () => {
  const { base } = await aguiServer(
    (_input, context) => {
      context.emitText('answer');
    },
    { maxHistoryMessages: 4 },
  );

  const messages = [];
  for (let index = 1; index <= 4; index += 1) {
    messages.push(user(`u${index}`, `question ${index}`));
    const frames = await events(await postRun(base, `run-${index}`, messages));
    const reply = frames.find((frame) => frame.type === EventType.TEXT_MESSAGE_START);
    messages.push({ id: reply.messageId, role: 'assistant', content: 'answer' });
  }

  const body = await historyBody(await history(base, { threadId: 'thread' }));
  expect(body.messages).toMatchObject(messages.slice(-4));
});

it.each([{ maxHistoryMessages: 4 }, { maxHistoryBytes: 1500 }])(
  'keeps the latest turns when overlapping history repeats ids under %o',
  async (limits) => {
    const { base } = await aguiServer((_input, context) => {
      context.emitText('answer');
    }, limits);
    // Two turns fit the byte budget, but three user messages alone exceed it.
    const question = 'x'.repeat(512);
    await events(await postRun(base, 'run-1', [user('u1', question)]));
    await events(await postRun(base, 'run-2', [user('u2', question)]));
    const read = async () => (await historyBody(await history(base, { threadId: 'thread' }))).messages;
    const previous = await read();
    expect(previous).toHaveLength(4);

    await events(await postRun(base, 'run-3', [
      user('u2', 'stale'), previous[3], ...previous, user('u3', question),
    ]));

    const messages = await read();
    expect(messages).toHaveLength(4);
    expect(messages.slice(0, 2)).toEqual(previous.slice(2));
    expect(messages[2].id).toBe('u3');
  },
);

it('updates a partially resent turn without dropping the omitted reply', async () => {
  const { base } = await aguiServer((_input, context) => {
    context.emitText('answer');
  });

  await events(await postRun(base, 'run-1', [user('u1', 'original')]));
  await events(await postRun(base, 'run-2', [user('u1', 'edited'), user('u2', 'next')]));

  const body = await historyBody(await history(base, { threadId: 'thread' }));
  expect(body.messages.map(({ content }) => content)).toEqual([
    'edited',
    'answer',
    'next',
    'answer',
  ]);
});

it('keeps every message when the retention budget is disabled', async () => {
  const { base } = await aguiServer((_input, context) => {
    context.emitText('answer');
  }, { maxHistoryMessages: 0, maxHistoryBytes: 0 });

  for (let index = 1; index <= 4; index += 1) {
    await events(await postRun(base, `run-${index}`, [user(`u${index}`, `question ${index}`)]));
  }

  const body = await historyBody(await history(base, { threadId: 'thread' }));
  expect(body.messages).toHaveLength(8);
});

it('rejects an unbounded retention budget', async () => {
  expect(() => createAguiAgent({
    authenticate,
    execute: () => {},
    maxHistoryMessages: -1,
  })).toThrow(RangeError);
  expect(() => createAguiAgent({
    authenticate,
    execute: () => {},
    maxHistoryBytes: Number.MAX_SAFE_INTEGER + 1,
  })).toThrow(RangeError);
});

it('persists the built-in transcript across storage reopen', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agui-history-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const storage = (): ProtocolStorage => new FileProtocolStorage(directory);

  const first = await aguiServer((_input, context) => {
    context.emitText('persisted');
  }, { storage: storage() });
  await events(await postRun(first.base, 'run-1', [user('u1', 'hello')]));
  await first.close();

  const second = await aguiServer(() => {}, { storage: storage() });
  const body = await historyBody(await history(second.base, { threadId: 'thread' }));
  expect(body.messages.map(({ role, content }) => [role, content])).toEqual([
    ['user', 'hello'],
    ['assistant', 'persisted'],
  ]);
});
