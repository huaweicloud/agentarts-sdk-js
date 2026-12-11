import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { AgentArtsRuntimeApp } from '@huaweicloud/agentarts-sdk/sdk/runtime';
import {
  mountManagedChatHttp,
  type ManagedChatCallbackEvent,
  type ManagedChatCallbacks,
} from '../../packages/agentarts-protocol-managed-chat/src/index.js';

async function serve(callbacks: Partial<ManagedChatCallbacks> = {}) {
  const app = new AgentArtsRuntimeApp({ maxConcurrency: 1 });
  const unused = () => {
    throw new Error('Unexpected adapter callback');
  };
  const registration = mountManagedChatHttp(app, {
    authenticate: () => ({ tenantId: 'tenant', subject: 'caller' }),
    startChat: unused,
    answerQuestion: unused,
    readHistory: unused,
    interrupt: unused,
    ...callbacks,
  });
  const server = app.run('127.0.0.1', 0);
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/';
  return {
    post: (route: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(base + route, {
        method: 'POST',
        headers: {
          authorization: 'Bearer token',
          'x-hw-agentarts-session-id': 'session',
          'content-type': 'application/json',
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    async close() {
      await registration.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function* one(event: ManagedChatCallbackEvent) {
  yield event;
}

it('leaves the Playground route unregistered when the adapter omits startPlayground', async () => {
  const host = await serve();
  try {
    expect((await host.post('playground', { query: 'test' })).status).toBe(404);
  } finally {
    await host.close();
  }
});

it('starts a configured Playground turn and resumes its execution through completions', async () => {
  let finish!: () => void;
  let turnId!: string;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const config = { query: 'start', system_prompt: 'debug prompt', allowed_tools: ['read_file'] };
  const host = await serve({
    startPlayground(body, ctx) {
      expect(body).toEqual(config);
      turnId = ctx.requestId;
      return {
        events: one({
          id: turnId,
          event: 'chat.ask_user_question',
          data: {
            request_id: 'question',
            source: 'permission_interrupt',
            questions: [{ question: 'Approve?', options: [{ label: 'Yes' }] }],
          },
        }),
        executionDone: done,
      };
    },
    answerQuestion(body, ctx) {
      expect(body.request_id).toBe('question');
      expect(ctx.sessionId).toBe('session');
      finish();
      return {
        turnId,
        events: one({
          id: turnId,
          event: 'chat.final',
          data: { request_id: turnId, session_id: ctx.sessionId, content: 'resumed' },
        }),
      };
    },
    startChat(body, ctx) {
      expect(body).toEqual({ query: 'ordinary' });
      return one({
        id: ctx.requestId,
        event: 'chat.final',
        data: { request_id: ctx.requestId, session_id: ctx.sessionId, content: 'ordinary' },
      });
    },
  });
  try {
    expect((await host.post('playground', {})).status).toBe(400);
    const first = await host.post('playground', config, {
      authorization: 'V11-HMAC-SHA256 test',
      'x-sdk-content-sha256': 'UNSIGNED-PAYLOAD',
    });
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toContain('text/event-stream');
    expect(await first.text()).toContain('event: chat.ask_user_question');
    expect((await host.post('completions', { query: 'ordinary' })).status).toBe(503);
    expect((await host.post('playground', config)).status).toBe(503);
    const resumed = await host.post('completions', {
      request_id: 'question',
      status: 'answered',
      source: 'permission_interrupt',
      answers: [{ selected_options: ['Yes'] }],
    });
    expect(await resumed.text()).toContain('id: ' + turnId + '\nevent: chat.final');
    expect(await (await host.post('completions', { query: 'ordinary' })).text()).toContain(
      'event: chat.final',
    );
  } finally {
    finish();
    await host.close();
  }
});
