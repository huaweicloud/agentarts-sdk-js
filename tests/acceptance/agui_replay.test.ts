import { afterEach, expect, it } from 'vitest';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { AgentArtsRuntimeApp } from 'agentarts-sdk/sdk/runtime';
import {
  EventType, createAguiAgent, type AguiAgentOptions,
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

function post(
  base: string,
  body: unknown,
  token = 'alice',
  headers: Record<string, string> = {},
) {
  return fetch(base, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
}

const user = (id: string, content: string) => ({ id, role: 'user', content });
const input = (threadId: string, runId: string, messages: unknown[], extra: Record<string, unknown> = {}) => ({
  threadId, runId, messages, ...extra,
});

it('keeps strict replay semantics when runId replay is disabled', async () => {
  let executions = 0;
  const { base } = await aguiServer((_input, context) => {
    executions += 1;
    context.emitText('answer');
  });

  const first = await events(await post(base, input('thread', 'run-1', [user('u1', 'hello')])));
  expect(first.at(-1)?.type).toBe(EventType.RUN_FINISHED);
  expect(executions).toBe(1);

  const minimal = await post(base, { runId: 'run-1' });
  expect(minimal.status).toBe(400);

  const conflict = await post(base, input('thread', 'run-1', [user('u2', 'changed')]));
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: 'RUN_CONFLICT' });

  const exact = await events(await post(base, input('thread', 'run-1', [user('u1', 'hello')])));
  expect(exact.at(-1)?.type).toBe(EventType.RUN_FINISHED);
  expect(executions).toBe(1);
});

it('replays a stored run by threadId and runId and requires threadId', async () => {
  let executions = 0;
  const { base } = await aguiServer((_input, context) => {
    executions += 1;
    context.emitText('answer');
  }, { replayByRunId: true });

  await events(await post(base, input('thread', 'run-1', [user('u1', 'hello')], { state: { count: 1 } })));
  expect(executions).toBe(1);

  const missing = await post(base, { runId: 'run-1' });
  expect(missing.status).toBe(400);
  await missing.json();

  const byThread = await events(await post(base, { runId: 'run-1', threadId: 'thread' }));
  expect(byThread.map((event) => event.type)).toEqual([
    EventType.RUN_STARTED,
    EventType.MESSAGES_SNAPSHOT,
    EventType.STATE_SNAPSHOT,
    EventType.RUN_FINISHED,
  ]);
  expect(byThread[0]).toMatchObject({ threadId: 'thread', runId: 'run-1' });
  expect(byThread[1].messages.map(({ role, content }: { role: string; content?: string }) => [role, content])).toEqual([
    ['user', 'hello'],
    ['assistant', 'answer'],
  ]);
  expect(byThread[2].snapshot).toEqual({ count: 1 });
  expect(executions).toBe(1);
});

it('returns 404 for an unknown lookup and still starts a new run', async () => {
  let executions = 0;
  const { base } = await aguiServer((_input, context) => {
    executions += 1;
    context.emitText('answer');
  }, { replayByRunId: true });

  const missing = await post(base, { runId: 'missing' });
  expect(missing.status).toBe(400);
  await missing.json();
  const targeted = await post(base, { runId: 'missing', threadId: 'thread' });
  expect(targeted.status).toBe(404);
  expect(await targeted.json()).toMatchObject({ error: 'RUN_NOT_FOUND' });
  expect(executions).toBe(0);

  const created = await events(await post(base, input('thread', 'run-new', [user('u1', 'hello')])));
  expect(created.at(-1)?.type).toBe(EventType.RUN_FINISHED);
  expect(executions).toBe(1);
});

it('replays an existing run when the supplied input fingerprint differs', async () => {
  let executions = 0;
  const { base } = await aguiServer((_input, context) => {
    executions += 1;
    context.emitText('answer');
  }, { replayByRunId: true });

  await events(await post(base, input('thread', 'run-1', [user('u1', 'original')])));
  const replay = await events(await post(
    base,
    input('thread', 'run-1', [user('u2', 'changed')], { state: { changed: true } }),
  ));
  expect(replay[1].messages[0].content).toBe('original');
  expect(replay.at(-1)?.type).toBe(EventType.RUN_FINISHED);
  expect(executions).toBe(1);
});

it('replays an existing run even when messages are not valid AG-UI input', async () => {
  let executions = 0;
  const { base } = await aguiServer((_input, context) => {
    executions += 1;
    context.emitText('answer');
  }, { replayByRunId: true });

  await events(await post(base, input('thread', 'run-1', [user('u1', 'hello')])));
  const replay = await events(await post(base, {
    threadId: 'thread',
    runId: 'run-1',
    messages: 'not-an-array',
  }));
  expect(replay[1].messages[0].content).toBe('hello');
  expect(executions).toBe(1);
});

it('does not replay a run that is still running', async () => {
  let started!: () => void;
  const began = new Promise<void>((resolve) => { started = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { base } = await aguiServer(async (_input, context) => {
    started();
    await gate;
    context.emitText('answer');
  }, { replayByRunId: true });

  const stream = await post(base, input('thread', 'run-1', [user('u1', 'hello')]));
  try {
    await began;
    const lookup = await post(base, { threadId: 'thread', runId: 'run-1' });
    expect(lookup.status).toBe(409);
    expect(await lookup.json()).toMatchObject({ error: 'RUN_INTERRUPTED' });
  } finally {
    release();
  }
  const completed = await events(stream);
  expect(completed.at(-1)?.type).toBe(EventType.RUN_FINISHED);
});

it('requires threadId to select a runId that repeats across threads', async () => {
  let executions = 0;
  const { base } = await aguiServer((_input, context) => {
    executions += 1;
    context.emitText('answer');
  }, { replayByRunId: true });

  await events(await post(base, input('thread-a', 'dup', [user('ua', 'alpha')])));
  await events(await post(base, input('thread-b', 'dup', [user('ub', 'beta')])));

  const missing = await post(base, { runId: 'dup' });
  expect(missing.status).toBe(400);
  await missing.json();

  const targeted = await events(await post(base, { runId: 'dup', threadId: 'thread-b' }));
  expect(targeted[0]).toMatchObject({ threadId: 'thread-b', runId: 'dup' });
  expect(targeted[1].messages[0].content).toBe('beta');
  expect(targeted[1].messages[1].content).toBe('answer');
  expect(executions).toBe(2);
});

it('keeps replay lookup inside the verified identity and platform session', async () => {
  const { base } = await aguiServer((_input, context) => {
    context.emitText('answer');
  }, {
    replayByRunId: true,
    extraAllowedHeaders: ['x-test-session'],
    resolveSessionScope: ({ headers }) =>
      typeof headers['x-test-session'] === 'string' ? headers['x-test-session'] : undefined,
  });

  await events(await post(
    base,
    input('thread', 'run-1', [user('u1', 'hello')]),
    'alice',
    { 'x-test-session': 'session-a' },
  ));

  const same = await post(base, { threadId: 'thread', runId: 'run-1' }, 'alice', { 'x-test-session': 'session-a' });
  expect(same.status).toBe(200);
  await events(same);

  for (const [token, headers] of [
    ['bob', { 'x-test-session': 'session-a' }],
    ['alice', { 'x-test-session': 'session-b' }],
    ['alice', {}],
  ] as const) {
    const denied = await post(base, { threadId: 'thread', runId: 'run-1' }, token, headers);
    expect(denied.status).toBe(404);
    expect(await denied.json()).toMatchObject({ error: 'RUN_NOT_FOUND' });
  }
});

it('returns 404 after the run has been evicted from the thread', async () => {
  const { base } = await aguiServer((_input, context) => {
    context.emitText('answer');
  }, { replayByRunId: true });

  for (let index = 1; index <= 9; index += 1) {
    await events(await post(base, input('thread', `run-${index}`, [user(`u${index}`, `question ${index}`)])));
  }

  const evicted = await post(base, { threadId: 'thread', runId: 'run-1' });
  expect(evicted.status).toBe(404);
  expect(await evicted.json()).toMatchObject({ error: 'RUN_NOT_FOUND' });

  const retained = await post(base, { threadId: 'thread', runId: 'run-9' });
  expect(retained.status).toBe(200);
  await events(retained);
});

it('replays retained failures as RUN_ERROR and validates the option', async () => {
  const { base } = await aguiServer(() => {
    throw new Error('private failure');
  }, { replayByRunId: true });

  const initial = await events(await post(base, input('thread', 'run-failed', [user('u1', 'hello')])));
  expect(initial.at(-1)?.type).toBe(EventType.RUN_ERROR);

  const replay = await events(await post(base, { threadId: 'thread', runId: 'run-failed' }));
  expect(replay.at(-1)).toMatchObject({ type: EventType.RUN_ERROR, code: 'EXECUTION_FAILED' });
  expect(JSON.stringify(replay)).not.toContain('private failure');

  expect(() => createAguiAgent({
    authenticate,
    execute: () => {},
    replayByRunId: 'yes' as never,
  })).toThrow(TypeError);
});
