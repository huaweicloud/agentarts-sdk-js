import { afterEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import { AgentArtsRuntimeApp, MemoryProtocolStorage, type ProtocolStorage } from 'agentarts-sdk/sdk/runtime';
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

async function frames(response: globalThis.Response) {
  expect(response.status).toBe(200);
  return (await response.text())
    .split('\n\n')
    .filter((frame) => frame.startsWith('data:'))
    .map((frame) => JSON.parse(frame.slice(5).trim()));
}

function post(
  base: string,
  body: unknown,
  signal: AbortSignal = AbortSignal.timeout(5000),
) {
  return fetch(base, {
    method: 'POST',
    headers: {
      authorization: 'Bearer alice',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal,
  });
}

const user = (id: string, content: string) => ({ id, role: 'user', content });
const input = (threadId: string, runId: string, content: string) => ({
  threadId, runId, messages: [user('u1', content)],
});

async function completedReplay(base: string, body: unknown) {
  let last = '';
  await vi.waitFor(async () => {
    const response = await post(base, body);
    last = await response.text();
    expect(response.status, last).toBe(200);
    expect(last).toContain('"type":"RUN_FINISHED"');
  }, { timeout: 5000, interval: 20 });
  return last.split('\n\n')
    .filter((frame) => frame.startsWith('data:'))
    .map((frame) => JSON.parse(frame.slice(5).trim()));
}

it('keeps an active run alive after disconnect when detachOnDisconnect is enabled', async () => {
  let executions = 0;
  let sawAbort = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const { base } = await aguiServer(async (_input, context) => {
    executions += 1;
    context.signal.addEventListener('abort', () => { sawAbort = true; }, { once: true });
    context.emitText('working');
    started();
    await gate;
    context.emitText(' done');
  }, { detachOnDisconnect: true });

  const body = input('thread', 'run-1', 'hello');
  const abort = new AbortController();
  await post(base, body, abort.signal);
  await begun;
  abort.abort();
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(sawAbort).toBe(false);
  release();

  const replay = await completedReplay(base, body);
  expect(replay.at(-1)).toMatchObject({
    type: EventType.RUN_FINISHED,
    outcome: { type: 'success' },
  });
  const snapshot = replay.find((event) => event.type === EventType.MESSAGES_SNAPSHOT);
  expect(snapshot?.messages.at(-1)).toMatchObject({
    role: 'assistant',
    content: 'working done',
  });
  expect(executions).toBe(1);
});

it('attaches a reconnecting request to a detached run without executing again', async () => {
  let executions = 0;
  let sawAbort = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const { base } = await aguiServer(async (_input, context) => {
    executions += 1;
    context.signal.addEventListener('abort', () => { sawAbort = true; }, { once: true });
    context.emitText('working');
    started();
    await gate;
    context.emitText(' done');
  }, { detachOnDisconnect: true, attachRunning: true });

  const body = input('thread', 'run-1', 'hello');
  const abort = new AbortController();
  await post(base, body, abort.signal);
  await begun;
  abort.abort();
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(sawAbort).toBe(false);

  const conflict = await post(base, input('thread', 'run-1', 'changed'));
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: 'RUN_CONFLICT' });

  const next = await post(base, input('thread', 'run-2', 'hello'));
  expect(next.status).toBe(409);
  expect(await next.json()).toMatchObject({
    error: 'RUN_ALREADY_ACTIVE', threadId: 'thread', runId: 'run-1',
  });

  const attached = await post(base, body);
  const attachedEvents = frames(attached);
  release();
  const events = await attachedEvents;

  expect(events[0]).toMatchObject({
    type: EventType.RUN_STARTED,
    threadId: 'thread',
    runId: 'run-1',
  });
  expect(events.filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((event) => event.delta).join('')).toBe('working done');
  expect(events.at(-1)).toMatchObject({
    type: EventType.RUN_FINISHED,
    outcome: { type: 'success' },
  });
  expect(executions).toBe(1);
});

it('attaches by replay target when replayByRunId and attachRunning are both enabled', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const { base } = await aguiServer(async (_input, context) => {
    context.emitText('working');
    started();
    await gate;
    context.emitText(' done');
  }, { detachOnDisconnect: true, attachRunning: true, replayByRunId: true });

  const abort = new AbortController();
  await post(base, input('thread', 'run-1', 'hello'), abort.signal);
  await begun;
  abort.abort();
  await new Promise((resolve) => setTimeout(resolve, 100));

  const attached = await post(base, { threadId: 'thread', runId: 'run-1' });
  const attachedEvents = frames(attached);
  release();
  const events = await attachedEvents;
  expect(events.filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((event) => event.delta).join('')).toBe('working done');
  expect(events.at(-1)).toMatchObject({
    type: EventType.RUN_FINISHED,
    outcome: { type: 'success' },
  });
});

it('attaches mismatched full input to a live run when replayByRunId is enabled', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const memory = new MemoryProtocolStorage();
  let hideLookup = false;
  const storage: ProtocolStorage = {
    async get<T>(scope: string, key: string) {
      if (hideLookup) {
        hideLookup = false;
        return undefined;
      }
      return memory.get<T>(scope, key);
    },
    update: (scope, key, change) => memory.update(scope, key, change),
    list: scope => memory.list(scope),
  };
  const { base } = await aguiServer(async (_input, context) => {
    context.emitText('working');
    started();
    await gate;
    context.emitText(' done');
  }, { storage, detachOnDisconnect: true, attachRunning: true, replayByRunId: true });

  const abort = new AbortController();
  await post(base, input('thread', 'run-1', 'hello'), abort.signal);
  await begun;
  abort.abort();
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Hide the persisted run once so the replay lookup misses and the request
  // reaches the live-run branch, as it does when the record is unavailable.
  // The retry only regenerates the message id, which still changes the
  // protocolFingerprint of the whole normalized input.
  hideLookup = true;
  const attached = await post(base, {
    threadId: 'thread', runId: 'run-1', messages: [{ id: 'u2', role: 'user', content: 'hello' }],
  });
  const attachedEvents = frames(attached);
  release();
  const events = await attachedEvents;
  expect(events.filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((event) => event.delta).join('')).toBe('working done');
  expect(events.at(-1)).toMatchObject({
    type: EventType.RUN_FINISHED,
    outcome: { type: 'success' },
  });
});

it('retains enough live events for a long-running run to attach again', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const { base } = await aguiServer(async (_input, context) => {
    for (let index = 0; index < 300; index += 1) context.emitText('x');
    started();
    await gate;
    context.emitText('y');
  }, { detachOnDisconnect: true, attachRunning: true });

  const abort = new AbortController();
  await post(base, input('thread', 'run-1', 'hello'), abort.signal);
  await begun;
  abort.abort();
  await new Promise((resolve) => setTimeout(resolve, 100));

  const attached = await post(base, input('thread', 'run-1', 'hello'));
  const attachedEvents = frames(attached);
  release();
  const events = await attachedEvents;
  expect(events.filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((event) => event.delta).join('')).toBe('x'.repeat(300) + 'y');
  expect(events.some((event) => event.type === EventType.RUN_ERROR)).toBe(false);
  expect(events.at(-1)).toMatchObject({
    type: EventType.RUN_FINISHED,
    outcome: { type: 'success' },
  });
});

it('keeps disconnect cancellation and active-run rejection as the default', async () => {
  let executions = 0;
  let failed = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const { base } = await aguiServer(async (_input, context) => {
    executions += 1;
    context.signal.addEventListener('abort', () => { failed = true; }, { once: true });
    context.emitText('working');
    started();
    await Promise.race([
      gate,
      new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true })),
    ]);
  });

  const body = input('thread', 'run-1', 'hello');
  const abort = new AbortController();
  await post(base, body, abort.signal);
  await begun;
  const duplicate = await post(base, body);
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toMatchObject({
    error: 'RUN_ALREADY_ACTIVE', threadId: 'thread', runId: 'run-1',
  });

  const next = await post(base, input('thread', 'run-2', 'hello'));
  expect(next.status).toBe(409);
  expect(await next.json()).toMatchObject({
    error: 'RUN_ALREADY_ACTIVE', threadId: 'thread', runId: 'run-1',
  });

  abort.abort();
  await vi.waitFor(() => expect(failed).toBe(true), { timeout: 5000 });
  release();

  const replay = await completedReplay(base, body);
  expect(replay.at(-1)).toMatchObject({
    type: EventType.RUN_FINISHED,
    outcome: { type: 'cancelled' },
  });
  expect(executions).toBe(1);
});

it('returns active run identifiers when another instance owns the thread', async () => {
  const storage = new MemoryProtocolStorage();
  const options = { storage, namespace: 'shared-thread' };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const execute: AguiAgentOptions['execute'] = async (_input, context) => {
    context.emitText('working');
    started();
    await Promise.race([
      gate,
      new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true })),
    ]);
  };
  const first = await aguiServer(execute, options);
  const second = await aguiServer(execute, options);

  const running = await post(first.base, input('thread', 'run-1', 'hello'));
  await begun;
  const conflict = await post(second.base, input('thread', 'run-2', 'hello'));
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    error: 'RUN_ALREADY_ACTIVE', threadId: 'thread', runId: 'run-1',
  });

  release();
  await running.text();
});

it('stops an active run with the managed-chat-compatible envelope', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const { base } = await aguiServer(async (_input, context) => {
    context.emitText('working');
    started();
    await Promise.race([
      gate,
      new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true })),
    ]);
  });
  const body = input('thread', 'run-1', 'hello');
  const response = await post(base, body);
  const running = frames(response);
  await begun;

  const stopped = await fetch(base + '/stop', {
    method: 'POST',
    headers: { authorization: 'Bearer alice', 'content-type': 'application/json' },
    body: JSON.stringify({ threadId: 'thread', runId: 'run-1' }),
    signal: AbortSignal.timeout(5000),
  });
  expect(stopped.status).toBe(200);
  expect(await stopped.json()).toMatchObject({
    request_id: expect.any(String),
    ok: true,
    data: { result: {
      event_type: 'agui.stop_result', threadId: 'thread', runId: 'run-1',
      success: true, outcome: { type: 'cancelled' },
    } },
  });
  expect((await running).at(-1)).toMatchObject({
    type: EventType.RUN_FINISHED,
    outcome: { type: 'cancelled' },
  });
  release();

  const inactive = await fetch(base + '/stop', {
    method: 'POST',
    headers: { authorization: 'Bearer alice', 'content-type': 'application/json' },
    body: JSON.stringify({ threadId: 'thread', runId: 'run-1' }),
    signal: AbortSignal.timeout(5000),
  });
  expect(inactive.status).toBe(200);
  expect(await inactive.json()).toMatchObject({
    request_id: expect.any(String),
    ok: false,
    data: { result: {
      event_type: 'agui.stop_result', success: false, message: 'No active run',
    } },
  });
});

it.each(['signal reason', 'timer abort', 'different abort'])(
  'reports the correct stop result when execute rejects with a %s',
  async (mode) => {
    let executions = 0;
    const { base } = await aguiServer(async (_input, { signal, emitText }) => {
      executions += 1;
      emitText('working');
      if (mode === 'timer abort') {
        await delay(10_000, undefined, { signal });
        return;
      }
      await once(signal, 'abort');
      if (mode === 'different abort') throw new DOMException('Other operation aborted', 'AbortError');
      signal.throwIfAborted();
    });
    const body = input('thread', 'run-1', 'hello');
    const response = await post(base, body);
    const running = frames(response);
    const stopped = await post(base + '/stop', { threadId: body.threadId, runId: body.runId });
    const live = (await running).at(-1);
    const replay = (await frames(await post(base, body))).at(-1);

    expect(executions).toBe(1);
    expect(stopped.status).toBe(200);
    const cancelled = mode !== 'different abort';
    const terminal = cancelled
      ? { type: EventType.RUN_FINISHED, outcome: { type: 'cancelled' } }
      : { type: EventType.RUN_ERROR, code: 'EXECUTION_FAILED' };
    expect.soft(await stopped.json()).toMatchObject({
      ok: cancelled, data: { result: { success: cancelled } },
    });
    expect.soft(live).toMatchObject(terminal);
    expect(replay).toMatchObject(terminal);
  },
);

it('returns 404 for a stop on an unknown run and keeps stop authenticated', async () => {
  const { base } = await aguiServer(() => {});
  const missing = await fetch(base + '/stop', {
    method: 'POST',
    headers: { authorization: 'Bearer alice', 'content-type': 'application/json' },
    body: JSON.stringify({ threadId: 'missing', runId: 'run-1' }),
    signal: AbortSignal.timeout(5000),
  });
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ error: 'RUN_NOT_FOUND' });

  const anonymous = await fetch(base + '/stop', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ threadId: 'missing', runId: 'run-1' }),
    signal: AbortSignal.timeout(5000),
  });
  expect(anonymous.status).toBe(401);
});

it('validates the lifecycle options', () => {
  expect(() => createAguiAgent({
    authenticate,
    execute: () => {},
    detachOnDisconnect: 'yes' as never,
  })).toThrow(TypeError);
  expect(() => createAguiAgent({
    authenticate,
    execute: () => {},
    attachRunning: 1 as never,
  })).toThrow(TypeError);
});

it('returns field paths for invalid AG-UI input without echoing values', async () => {
  const execute = vi.fn(() => {});
  const { base } = await aguiServer(execute);
  const secret = 'SECRET-TOKEN-123';
  const messages = [
    { id: 'u1', role: 'user', content: [{ type: 'text', text: '你好' }] },
    { id: 'a1', role: 'assistant', content: [{ type: 'text', text: secret }] },
    { id: 'u2', role: 'user', content: [{ type: 'text', text: '测试' }] },
  ];
  const invalid = { threadId: 'thread', runId: 'run-invalid', messages };
  const response = await post(base, invalid);
  expect(response.status).toBe(400);
  const body = await response.json();
  expect(body).toMatchObject({
    error: 'INVALID_INPUT',
    message: 'Invalid AG-UI input',
    detail: [{
      path: ['messages', 1, 'content'],
      code: 'invalid_type',
      message: 'Invalid input: expected string, received array',
    }],
  });
  expect(JSON.stringify(body)).not.toContain(secret);
  expect(execute).not.toHaveBeenCalled();

  const accepted = await frames(await post(base, {
    ...invalid,
    runId: 'run-valid',
    messages: messages.map((message) => (
      message.role === 'assistant' ? { ...message, content: secret } : message
    )),
  }));
  expect(accepted.at(-1)).toMatchObject({
    type: EventType.RUN_FINISHED,
    outcome: { type: 'success' },
  });
  expect(execute).toHaveBeenCalledOnce();
});

it('bounds AG-UI validation details when many messages are invalid', async () => {
  const { base } = await aguiServer(() => {});
  const messages = Array.from({ length: 12 }, (_, index) => ({
    id: `a${index}`,
    role: 'assistant',
    content: [{ type: 'text', text: `SECRET-${index}` }],
  }));
  const response = await post(base, { threadId: 'thread', runId: 'run-many', messages });
  expect(response.status).toBe(400);
  const text = await response.text();
  const body = JSON.parse(text);
  expect(body.error).toBe('INVALID_INPUT');
  expect(body.detail).toHaveLength(8);
  expect(body.detail[0]).toMatchObject({ path: ['messages', 0, 'content'], code: 'invalid_type' });
  expect(text).not.toContain('SECRET-');
  expect(text.length).toBeLessThan(8 * 1024);
});

it('adds interrupt ids to resume errors without echoing resume payloads', async () => {
  const secret = 'RESUME-SECRET-123';
  const { base } = await aguiServer((_input, context) => {
    if (!context.resume.length) {
      return context.interrupt([{
        id: 'ask',
        reason: 'approval',
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      }]);
    }
    return { result: 'ok' };
  });
  const thread = 'resume-thread';
  const first = await frames(await post(base, input(thread, 'run-1', 'hello')));
  expect(first.at(-1)).toMatchObject({ outcome: { type: 'interrupt' } });

  const incomplete = await post(base, input(thread, 'run-2', 'hello'));
  expect(incomplete.status).toBe(400);
  expect(await incomplete.json()).toMatchObject({
    error: 'INCOMPLETE_RESUME',
    detail: [{ path: ['resume', 'ask'], code: 'missing_interrupt' }],
  });

  const duplicate = await post(base, {
    ...input(thread, 'run-3', 'hello'),
    resume: [
      { interruptId: 'ask', status: 'cancelled' },
      { interruptId: 'ask', status: 'resolved', payload: secret },
    ],
  });
  expect(duplicate.status).toBe(400);
  const duplicateText = await duplicate.text();
  expect(JSON.parse(duplicateText)).toMatchObject({
    error: 'INVALID_RESUME',
    detail: [{ path: ['resume', 1], code: 'duplicate_interrupt' }],
  });
  expect(duplicateText).not.toContain(secret);

  const expired = await post(base, {
    ...input(thread, 'run-4', 'hello'),
    resume: [{ interruptId: 'ask', status: 'resolved', payload: secret }],
  });
  expect(expired.status).toBe(400);
  const expiredText = await expired.text();
  expect(JSON.parse(expiredText)).toMatchObject({
    error: 'EXPIRED_INTERRUPT',
    detail: [{ path: ['resume', 'ask'], code: 'expired_interrupt' }],
  });
  expect(expiredText).not.toContain(secret);
});
