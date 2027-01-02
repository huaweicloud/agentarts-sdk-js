import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import {
  AgentArtsRuntimeApp,
  FileProtocolStorage,
  MemoryProtocolStorage,
  type ProtocolStorage,
} from 'agentarts-sdk/sdk/runtime';
import {
  AguiExecutionError,
  EventType,
  createAguiAgent,
  type AguiAgentOptions,
  type Event,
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

type HistoryEvent = { type: string; [key: string]: any };

async function historyBody(response: globalThis.Response) {
  expect(response.status).toBe(200);
  return (await response.json()) as {
    messages: HistoryEvent[];
    pageIdx: number;
    pageSize: number;
    totalPages: number;
  };
}

const user = (id: string, content: string) => ({ id, role: 'user', content });

const runIds = (body: { messages: HistoryEvent[] }) =>
  body.messages.filter((event) => event.type === EventType.RUN_STARTED).map((event) => event.runId);

const contentDeltas = (body: { messages: HistoryEvent[] }) =>
  body.messages
    .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((event) => event.delta);

it('returns one AG-UI event stream per completed run', async () => {
  const { base } = await aguiServer((input, context) => {
    const last = input.messages.at(-1);
    const content =
      last && 'content' in last && typeof last.content === 'string' ? last.content : '';
    context.emitText(`echo:${content}`);
  });

  const firstRun = await events(await postRun(base, 'run-1', [user('u1', 'first')]));
  const secondRun = await events(await postRun(base, 'run-2', [user('u2', 'second')]));
  expect(firstRun[0]).toMatchObject({ type: EventType.RUN_STARTED, runId: 'run-1' });
  expect(firstRun[0]).not.toHaveProperty('input');
  expect(secondRun[0]).not.toHaveProperty('input');

  const response = await history(base, { threadId: 'thread' });
  expect(response.headers.get('content-type')).toContain('application/json');
  const body = await historyBody(response);
  expect(body).toMatchObject({ pageIdx: 1, pageSize: 50, totalPages: 1 });
  expect(body.messages.map((event) => event.type)).toEqual([
    EventType.RUN_STARTED,
    EventType.TEXT_MESSAGE_START,
    EventType.TEXT_MESSAGE_CONTENT,
    EventType.TEXT_MESSAGE_END,
    EventType.RUN_FINISHED,
    EventType.RUN_STARTED,
    EventType.TEXT_MESSAGE_START,
    EventType.TEXT_MESSAGE_CONTENT,
    EventType.TEXT_MESSAGE_END,
    EventType.RUN_FINISHED,
  ]);
  expect(
    body.messages
      .filter((event) => event.type === EventType.RUN_STARTED)
      .map((event) => event.input),
  ).toMatchObject([
    { threadId: 'thread', runId: 'run-1', messages: [user('u1', 'first')] },
    { threadId: 'thread', runId: 'run-2', messages: [user('u2', 'second')] },
  ]);
  expect(contentDeltas(body)).toEqual(['echo:first', 'echo:second']);
  expect(runIds(body)).toEqual(['run-1', 'run-2']);
});

it.each(['result bytes', 'error details'])(
  'records the live terminal error in history when %s exceed run storage',
  async (oversized) => {
    let executions = 0;
    const { base } = await aguiServer(
      () => {
        executions++;
        if (oversized === 'result bytes') return { result: 'x'.repeat(2048) };
        throw new AguiExecutionError({
          code: 'MODEL_TIMEOUT',
          message: 'Too late',
          usage: Array.from({ length: 64 }, () => ({ inputTokens: 1 })),
        });
      },
      {
        storage: new MemoryProtocolStorage({ maxRecordBytes: 1024 }),
        historyStorage: new MemoryProtocolStorage(),
      },
    );
    const messages = [user('u1', 'hello')];
    const live = await events(await postRun(base, 'run-1', messages));
    const replay = await events(await postRun(base, 'run-1', messages));
    const saved = await historyBody(await history(base, { threadId: 'thread' }));

    expect(executions).toBe(1);
    expect(live.at(-1)).toMatchObject({ type: EventType.RUN_ERROR, code: 'EXECUTION_FAILED' });
    expect(replay.at(-1)).toEqual(live.at(-1));
    expect(saved.messages[0]).toMatchObject({ type: EventType.RUN_STARTED, input: { messages } });
    expect(saved.messages.slice(1)).toEqual(live.slice(1));
  },
);

it('records the input of a failed run in history', async () => {
  const { base } = await aguiServer(() => {
    throw new Error('boom');
  });
  await events(await postRun(base, 'run-failed', [user('u1', 'prompt')]));

  const body = await historyBody(await history(base, { threadId: 'thread' }));
  expect(
    body.messages.find((event) => event.type === EventType.RUN_STARTED),
  ).toMatchObject({
    type: EventType.RUN_STARTED,
    runId: 'run-failed',
    input: {
      threadId: 'thread',
      runId: 'run-failed',
      messages: [user('u1', 'prompt')],
    },
  });
  expect(body.messages.at(-1)).toMatchObject({ type: EventType.RUN_ERROR });
});

it('snapshots the run input before the executor runs', async () => {
  const { base } = await aguiServer((input, context) => {
    input.messages.push(user('injected', 'injected') as never);
    context.emitText('answer');
  });
  await events(await postRun(base, 'run-1', [user('u1', 'original')]));

  const body = await historyBody(await history(base, { threadId: 'thread' }));
  expect(
    body.messages.find((event) => event.type === EventType.RUN_STARTED),
  ).toMatchObject({
    input: {
      threadId: 'thread',
      runId: 'run-1',
      messages: [user('u1', 'original')],
    },
  });
});

it('keeps recording new runs when a client resends the full conversation', async () => {
  const { base } = await aguiServer((input, context) => {
    const last = input.messages.at(-1);
    const content =
      last && 'content' in last && typeof last.content === 'string' ? last.content : '';
    context.emitText(`echo:${content}`);
  });

  // Each round resends the whole conversation, so every recorded
  // RUN_STARTED.input repeats earlier messages. The accumulated record must
  // hit the storage complexity budget instead of the retention limits, and the
  // writer has to shed the oldest runs while still recording the newest one.
  const rounds = 120;
  const conversation: Array<Record<string, unknown>> = [];
  for (let index = 1; index <= rounds; index += 1) {
    conversation.push(user(`u${index}`, `question ${index}`));
    const stream = await events(await postRun(base, `run-${index}`, conversation));
    expect(stream.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      runId: `run-${index}`,
    });
    conversation.push({ id: `a${index}`, role: 'assistant', content: `echo:question ${index}` });
  }

  const body = await historyBody(
    await history(base, { threadId: 'thread', pageIdx: '1', pageSize: '1000' }),
  );
  const starts = body.messages.filter((event) => event.type === EventType.RUN_STARTED);
  expect(starts.length).toBeGreaterThan(0);
  expect(starts.length).toBeLessThan(rounds);
  expect(starts.at(-1)).toMatchObject({
    runId: `run-${rounds}`,
    input: {
      threadId: 'thread',
      runId: `run-${rounds}`,
      messages: expect.arrayContaining([user(`u${rounds}`, `question ${rounds}`)]),
    },
  });
  expect(body.messages.at(-1)).toMatchObject({
    type: EventType.RUN_FINISHED,
    runId: `run-${rounds}`,
  });
  expect(contentDeltas(body)).toContain(`echo:question ${rounds}`);
});

it('keeps event history beyond run retention and pages it from oldest to newest', async () => {
  const { base } = await aguiServer((_input, context) => {
    context.emitText('answer');
  });
  for (let index = 1; index <= 10; index += 1) {
    await events(await postRun(base, `run-${index}`, [user(`u${index}`, `question ${index}`)]));
  }

  const first = await historyBody(
    await history(base, { threadId: 'thread', pageIdx: '1', pageSize: '10' }),
  );
  expect(first.totalPages).toBe(5);
  expect(runIds(first)).toEqual(['run-1', 'run-2']);

  const last = await historyBody(
    await history(base, { threadId: 'thread', pageIdx: '5', pageSize: '10' }),
  );
  expect(runIds(last)).toEqual(['run-9', 'run-10']);

  const beyond = await historyBody(
    await history(base, { threadId: 'thread', pageIdx: '6', pageSize: '10' }),
  );
  expect(beyond).toMatchObject({ pageIdx: 6, pageSize: 10, totalPages: 5, messages: [] });

  const all = await historyBody(
    await history(base, { threadId: 'thread', pageIdx: '1', pageSize: '100' }),
  );
  expect(all.messages).toHaveLength(50);
});

it('returns one empty page before any run and enforces history request validation', async () => {
  const { base } = await aguiServer(() => {});

  const unauthenticated = await fetch(`${base}/history?threadId=thread`, {
    signal: AbortSignal.timeout(5000),
  });
  expect(unauthenticated.status).toBe(401);
  expect(await unauthenticated.json()).toMatchObject({ error: 'UNAUTHENTICATED' });

  expect(await historyBody(await history(base, { threadId: 'thread' }))).toMatchObject({
    messages: [],
    pageIdx: 1,
    pageSize: 50,
    totalPages: 1,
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
  expect(await (await history(base, { threadId: 'thread', pageIdx: '0' })).json()).toMatchObject({
    error: 'INVALID_PAGE',
  });
  expect(await (await history(base, { threadId: 'thread', pageSize: '0' })).json()).toMatchObject({
    error: 'INVALID_PAGE_SIZE',
  });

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
      context.emitText(
        last && 'content' in last && typeof last.content === 'string' ? last.content : '',
      );
    },
    {
      extraAllowedHeaders: ['x-test-session'],
      resolveSessionScope: ({ headers }) =>
        typeof headers['x-test-session'] === 'string' ? headers['x-test-session'] : undefined,
    },
  );

  await events(
    await postRun(base, 'alice-run', [user('a1', 'alice secret')], {
      headers: { 'x-test-session': 'session-a' },
    }),
  );
  await events(
    await postRun(base, 'bob-run', [user('b1', 'bob secret')], {
      headers: { authorization: 'Bearer bob', 'x-test-session': 'session-a' },
    }),
  );

  const alice = await historyBody(
    await history(
      base,
      { threadId: 'thread' },
      {
        headers: { 'x-test-session': 'session-a' },
      },
    ),
  );
  expect(contentDeltas(alice)).toEqual(['alice secret']);

  const bob = await historyBody(
    await history(
      base,
      { threadId: 'thread' },
      {
        headers: { authorization: 'Bearer bob', 'x-test-session': 'session-a' },
      },
    ),
  );
  expect(contentDeltas(bob)).toEqual(['bob secret']);

  const otherSession = await historyBody(
    await history(
      base,
      { threadId: 'thread' },
      {
        headers: { 'x-test-session': 'session-b' },
      },
    ),
  );
  expect(otherSession.messages).toEqual([]);

  const otherThread = await historyBody(
    await history(
      base,
      { threadId: 'other' },
      {
        headers: { 'x-test-session': 'session-a' },
      },
    ),
  );
  expect(otherThread.messages).toEqual([]);
});

it('includes server tool calls, tool results and reasoning in history', async () => {
  const { base } = await aguiServer((_input, context) => {
    context.emit({ type: EventType.REASONING_START, messageId: 'reasoning-1' });
    context.emit({
      type: EventType.REASONING_MESSAGE_START,
      role: 'reasoning',
      messageId: 'reasoning-1',
    });
    context.emit({
      type: EventType.REASONING_MESSAGE_CONTENT,
      messageId: 'reasoning-1',
      delta: 'thinking',
    });
    context.emit({ type: EventType.REASONING_MESSAGE_END, messageId: 'reasoning-1' });
    context.emit({ type: EventType.REASONING_END, messageId: 'reasoning-1' });
    const id = context.callTool('lookup', { query: 'x' });
    context.toolResult(id, 'tool answer');
    context.emitText('final answer');
  });

  await events(
    await postRun(base, 'run-1', [user('u1', 'question')], {
      tools: [{ name: 'lookup', description: 'Look something up', parameters: {} }],
    }),
  );
  const body = await historyBody(await history(base, { threadId: 'thread' }));
  expect(body.messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: EventType.REASONING_MESSAGE_CONTENT, delta: 'thinking' }),
      expect.objectContaining({ type: EventType.TOOL_CALL_START, toolCallName: 'lookup' }),
      expect.objectContaining({ type: EventType.TOOL_CALL_RESULT, content: 'tool answer' }),
      expect.objectContaining({ type: EventType.TEXT_MESSAGE_CONTENT, delta: 'final answer' }),
    ]),
  );
});

it('uses a server-authoritative event history provider and paginates a complete list', async () => {
  const seen: Array<{ query: unknown; context: unknown }> = [];
  const historyEvents: Event[] = [
    { type: EventType.RUN_STARTED, threadId: 'thread', runId: 'provider-run' },
    { type: EventType.TEXT_MESSAGE_START, messageId: 'provider-message', role: 'assistant' },
    { type: EventType.TEXT_MESSAGE_CONTENT, messageId: 'provider-message', delta: 'provider' },
    { type: EventType.TEXT_MESSAGE_END, messageId: 'provider-message' },
    {
      type: EventType.RUN_FINISHED,
      threadId: 'thread',
      runId: 'provider-run',
      outcome: { type: 'success' },
    },
  ];
  const { base } = await aguiServer(() => {}, {
    readHistory(query, context) {
      seen.push({ query, context });
      return historyEvents;
    },
  });

  const body = await historyBody(
    await history(base, { threadId: 'thread', pageIdx: '2', pageSize: '2' }),
  );
  expect(body).toMatchObject({ pageIdx: 2, pageSize: 2, totalPages: 3 });
  expect(body.messages.map((event) => event.type)).toEqual([
    EventType.TEXT_MESSAGE_CONTENT,
    EventType.TEXT_MESSAGE_END,
  ]);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.query).toEqual({ threadId: 'thread', pageIdx: 2, pageSize: 2 });
  expect(seen[0]!.context).toMatchObject({ principal: { tenantId: 'tenant', subject: 'alice' } });
});

it('rejects invalid provider history without exposing provider details', async () => {
  const { base } = await aguiServer(() => {}, {
    readHistory: () => ({ messages: [{ type: 'RUN_STARTED' }], totalPages: 1 }) as never,
  });
  const response = await history(base, { threadId: 'thread' });
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ error: 'INVALID_HISTORY' });
});

it('allows browser preflight for history only with GET', async () => {
  const { base } = await aguiServer(() => {}, { allowedOrigins: ['https://app.example'] });
  const preflight = (path: string, method: string) =>
    fetch(base + path, {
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

it('trims the oldest complete runs when the event transcript outgrows its budget', async () => {
  const { base } = await aguiServer(
    (_input, context) => {
      context.emitText('answer');
    },
    { maxHistoryMessages: 10 },
  );

  for (let index = 1; index <= 4; index += 1) {
    await events(await postRun(base, `run-${index}`, [user(`u${index}`, `question ${index}`)]));
  }

  const body = await historyBody(await history(base, { threadId: 'thread' }));
  expect(body.messages).toHaveLength(10);
  expect(runIds(body)).toEqual(['run-3', 'run-4']);
});

it('keeps every event when the retention budget is disabled', async () => {
  const { base } = await aguiServer(
    (_input, context) => {
      context.emitText('answer');
    },
    { maxHistoryMessages: 0, maxHistoryBytes: 0 },
  );

  for (let index = 1; index <= 4; index += 1) {
    await events(await postRun(base, `run-${index}`, [user(`u${index}`, `question ${index}`)]));
  }

  const body = await historyBody(await history(base, { threadId: 'thread' }));
  expect(body.messages).toHaveLength(20);
});

it('rejects an unbounded retention budget', async () => {
  expect(() =>
    createAguiAgent({
      authenticate,
      execute: () => {},
      maxHistoryMessages: -1,
    }),
  ).toThrow(RangeError);
  expect(() =>
    createAguiAgent({
      authenticate,
      execute: () => {},
      maxHistoryBytes: Number.MAX_SAFE_INTEGER + 1,
    }),
  ).toThrow(RangeError);
});

it('persists the built-in event log across storage reopen', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agui-history-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const storage = (): ProtocolStorage => new FileProtocolStorage(directory);

  const first = await aguiServer(
    (_input, context) => {
      context.emitText('persisted');
    },
    { storage: storage() },
  );
  await events(await postRun(first.base, 'run-1', [user('u1', 'hello')]));
  await first.close();

  const second = await aguiServer(() => {}, { storage: storage() });
  const body = await historyBody(await history(second.base, { threadId: 'thread' }));
  expect(body.messages.map((event) => event.type)).toEqual([
    EventType.RUN_STARTED,
    EventType.TEXT_MESSAGE_START,
    EventType.TEXT_MESSAGE_CONTENT,
    EventType.TEXT_MESSAGE_END,
    EventType.RUN_FINISHED,
  ]);
  expect(contentDeltas(body)).toEqual(['persisted']);
  expect(runIds(body)).toEqual(['run-1']);
});

it('persists the terminal interrupt event and its prompt in history', async () => {
  const { base } = await aguiServer((_input, context) => {
    context.emitText('Which option?');
    return context.interrupt([
      {
        id: 'ask',
        reason: 'ask_user_interrupt',
        message: 'Which option?',
        metadata: { questions: [{ question: 'Which option?' }] },
      },
    ]);
  });

  await events(await postRun(base, 'run-interrupt', [user('u1', 'choose')]));
  const body = await historyBody(await history(base, { threadId: 'thread' }));
  expect(contentDeltas(body)).toEqual(['Which option?']);
  expect(
    body.messages.find((event) => event.type === EventType.RUN_STARTED),
  ).toMatchObject({ input: { messages: [user('u1', 'choose')] } });
  expect(body.messages.at(-1)).toMatchObject({
    type: EventType.RUN_FINISHED,
    outcome: {
      type: 'interrupt',
      interrupts: [
        {
          id: 'ask',
          reason: 'ask_user_interrupt',
          message: 'Which option?',
          metadata: { questions: [{ question: 'Which option?' }] },
        },
      ],
    },
  });
});
