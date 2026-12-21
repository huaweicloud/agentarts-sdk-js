import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import {
  AgentArtsRuntimeApp,
  ConcurrencyLimitError,
  ProtocolHttpError,
} from '@huaweicloud/agentarts-sdk/sdk/runtime';
import {
  mountManagedChatHttp,
  type ManagedChatCallbacks,
  type ManagedChatCallbackEvent,
} from '../../packages/agentarts-protocol-managed-chat/src/index.js';

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of servers.splice(0)) await close();
});

const startBody = { query: 'hello' };
const answerBody = { source: 'ask_user_interrupt', status: 'skipped', request_id: 'prior-turn' };
const heartbeatMs = 20;

async function serve(callbacks: Partial<ManagedChatCallbacks>, heartbeat = 10_000) {
  const app = new AgentArtsRuntimeApp({ maxConcurrency: 1 });
  function unexpected(): never {
    throw new Error('Unexpected callback');
  }
  mountManagedChatHttp(app, {
    heartbeatMs: heartbeat,
    authenticate: () => ({ tenantId: 'tenant', subject: 'tester' }),
    startChat: unexpected,
    answerQuestion: unexpected,
    interrupt: unexpected,
    readHistory: unexpected,
    ...callbacks,
  });
  const server = app.run('127.0.0.1', 0);
  await once(server, 'listening');
  servers.push(async () => {
    await app.shutdown();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return {
    call: (body: object, route = 'completions') =>
      fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/${route}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer local',
          'content-type': 'application/json',
          'x-hw-agentarts-session-id': 'session',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      }),
    borrowSlot: () => app.acquireSlot().release(),
  };
}

it.each([
  { callback: 'startChat', body: startBody },
  { callback: 'answerQuestion', body: answerBody },
] as const)(
  'preserves HTTP 404 when $callback rejects after several heartbeat intervals',
  async ({ callback, body }) => {
    const { call } = await serve(
      {
        [callback]: async () => {
          await delay(4 * heartbeatMs);
          throw new ProtocolHttpError(404, 'NOT_FOUND', 'Not found during preflight');
        },
      },
      heartbeatMs,
    );
    const response = await call(body);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toMatchObject({ code: 404 });
  },
);

it('sends keepalive after accepting a source that is still waiting for its first event', async () => {
  const allowFirst = latch();
  const cleanup = latch();
  let signal!: AbortSignal;
  const { call } = await serve(
    {
      startChat(_, ctx) {
        signal = ctx.signal;
        async function* events(): AsyncGenerator<ManagedChatCallbackEvent> {
          await allowFirst.promise;
          yield {
            event: 'chat.final',
            data: { session_id: ctx.sessionId, request_id: ctx.requestId },
          };
        }
        return { events: events(), executionDone: cleanup.promise };
      },
    },
    heartbeatMs,
  );
  try {
    // With the callback already accepted, headers must arrive while the first business event is held.
    const response = await call(startBody);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    allowFirst.resolve();
    const frames = Array.from((await response.text()).matchAll(/^event: (.+)$/gm), (m) => m[1]);
    expect(frames[0]).toBe('keepalive');
    expect(frames.at(-1)).toBe('chat.final');
    expect(signal.aborted).toBe(false);
  } finally {
    allowFirst.resolve();
    cleanup.resolve();
  }
});

it.each(['before', 'after'] as const)(
  'aborts a detached execution failing %s the first frame and retains its cleanup slot',
  async (when) => {
    const cleanup = latch();
    const aborted = vi.fn();
    const { call, borrowSlot } = await serve({
      startChat(_, ctx) {
        ctx.signal.addEventListener('abort', aborted, { once: true });
        async function* events(): AsyncGenerator<ManagedChatCallbackEvent> {
          if (when === 'after') {
            yield {
              event: 'chat.delta',
              data: { content: 'first', session_id: ctx.sessionId, request_id: ctx.requestId },
            };
          }
          throw new Error('private execution detail');
        }
        return { events: events(), executionDone: cleanup.promise };
      },
    });
    try {
      const response = await call(startBody);
      if (when === 'before') {
        expect(response.status).toBe(500);
        expect(response.headers.get('content-type')).toContain('application/json');
        expect(await response.json()).toEqual({ code: 500, message: 'Internal Server Error' });
      } else {
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/event-stream');
        const text = await response.text();
        expect(Array.from(text.matchAll(/^event: (.+)$/gm), (m) => m[1])).toEqual([
          'chat.delta',
          'chat.error',
        ]);
        expect(text).not.toContain('private execution detail');
      }
      expect(aborted).toHaveBeenCalledOnce();
      expect(borrowSlot).toThrow(ConcurrencyLimitError);
    } finally {
      cleanup.resolve();
    }
    await vi.waitFor(() => expect(borrowSlot).not.toThrow());
  },
);

it('redacts Playground callback error diagnostics on the container wire', async () => {
  const signature = 'synthetic-obs-signature';
  const token = 'synthetic-obs-token';
  const obsUrl = `https://obs.example.test/skills/review.zip?Signature=${signature}&x-obs-security-token=${token}`;
  let turnId!: string;
  const { call } = await serve({
    async *startPlayground(body, ctx) {
      turnId = ctx.requestId;
      // The adapter can discard the signed link after downloading the skill.
      const link = body.skills!.pop()!.obs.obs_url;
      yield {
        id: turnId,
        event: 'chat.error',
        data: {
          session_id: ctx.sessionId,
          request_id: turnId,
          error: `cannot download ${link}`,
          details: [{ signature, token }],
        },
      };
    },
  });
  const response = await call(
    {
      query: 'hello',
      skills: [{ obs: { name: 'review', obs_url: obsUrl } }],
    },
    'playground',
  );
  expect(response.status).toBe(200);
  const wire = await response.text();
  expect(wire).not.toContain(signature);
  expect(wire).not.toContain(token);
  expect(wire).toContain(`id: ${turnId}\nevent: chat.error\n`);
  expect(JSON.parse(wire.match(/^data: (.+)$/m)![1]!)).toEqual({
    session_id: 'session',
    request_id: turnId,
    event_type: 'chat.error',
    error: expect.stringContaining('cannot download'),
    details: [{ signature: '[REDACTED]', token: '[REDACTED]' }],
  });
});

it('notifies the answer callback when its resumed event stream fails', async () => {
  const aborted = vi.fn();
  const { call } = await serve({
    async *answerQuestion(_, ctx) {
      ctx.signal.addEventListener('abort', aborted, { once: true });
      yield {
        event: 'chat.delta',
        data: { content: 'resumed', session_id: ctx.sessionId, request_id: ctx.requestId },
      };
      throw new Error('private resumed execution detail');
    },
  });
  const response = await call(answerBody);
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toContain('event: chat.error');
  expect(text).not.toContain('private resumed execution detail');
  expect(aborted).toHaveBeenCalledOnce();
});
