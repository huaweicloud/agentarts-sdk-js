import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { AgentArtsRuntimeApp } from '@huaweicloud/agentarts-sdk/sdk/runtime';
import {
  mountManagedChatHttp,
  type ManagedChatCallbackEvent,
  type ManagedChatHttpOptions,
} from '../../packages/agentarts-protocol-managed-chat/src/index.js';

const sessionHeaders = { 'x-hw-agentarts-session-id': 'thread-1' };
// Marks a request already verified by the trusted managed gateway.
const gatewayHeaders = { ...sessionHeaders, 'x-gateway-verified': 'yes' };

async function* one(event: ManagedChatCallbackEvent) {
  yield event;
}

async function serve(trustedGateway: boolean) {
  const app = new AgentArtsRuntimeApp({ maxConcurrency: 4 });
  const calls = { startChat: 0, answerQuestion: 0, interrupt: 0, readHistory: 0 };
  const options: ManagedChatHttpOptions = {
    trustedGateway,
    // The container does not inspect the client's original Authorization; the
    // trusted gateway marker is what the deployment's authenticator trusts here.
    authenticate: ({ headers }) =>
      headers['x-gateway-verified'] === 'yes' ? { tenantId: 'tenant', subject: 'caller' } : null,
    startChat: (_body, ctx) => {
      calls.startChat++;
      return one({
        id: ctx.requestId,
        event: 'chat.final',
        data: { request_id: ctx.requestId, session_id: ctx.sessionId, content: 'ok' },
      });
    },
    answerQuestion: () => {
      calls.answerQuestion++;
      throw new Error('no answer expected');
    },
    interrupt: ({ intent }) => {
      calls.interrupt++;
      return { request_id: 'turn', ok: intent === 'cancel' };
    },
    readHistory: () => {
      calls.readHistory++;
      return { messages: [], totalPages: 1 };
    },
  };
  const registration = mountManagedChatHttp(app, options);
  const server = app.run('127.0.0.1', 0);
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat';
  const dispose = async () => {
    await registration.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { base, calls, dispose };
}

it('rejects a non-boolean trustedGateway option', () => {
  const app = new AgentArtsRuntimeApp();
  const unexpected = () => {
    throw new Error('no adapter callback expected');
  };
  expect(() =>
    mountManagedChatHttp(app, {
      trustedGateway: 'yes' as never,
      authenticate: () => ({ tenantId: 't', subject: 'u' }),
      startChat: unexpected,
      answerQuestion: unexpected,
      interrupt: unexpected,
      readHistory: unexpected,
    }),
  ).toThrow(/trustedGateway/);
});

it('managed gateway mode dispatches every route with or without the original Authorization', async () => {
  const { base, calls, dispose } = await serve(true);
  try {
    // The original client Authorization may be preserved or dropped by the gateway.
    for (const authorization of [undefined, 'Bearer original-client-token'] as const) {
      const extra: Record<string, string> = authorization ? { authorization } : {};

      const completion = await fetch(base + '/completions', {
        method: 'POST',
        headers: { ...gatewayHeaders, ...extra, 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'hello' }),
      });
      expect(completion.status).toBe(200);
      expect(await completion.text()).toContain('chat.final');

      const history = await fetch(base + '/history', { headers: { ...gatewayHeaders, ...extra } });
      expect(history.status).toBe(200);
      expect(await history.text()).toContain('history.message');

      const interrupt = await fetch(base + '/interrupt', {
        method: 'POST',
        headers: { ...gatewayHeaders, ...extra },
      });
      expect(await interrupt.json()).toEqual({ request_id: 'turn', ok: true });
    }
    expect(calls).toEqual({ startChat: 2, answerQuestion: 0, interrupt: 2, readHistory: 2 });
  } finally {
    await dispose();
  }
});

it('managed gateway mode still returns 401 when the authenticator rejects', async () => {
  const { base, calls, dispose } = await serve(true);
  try {
    // No gateway marker: the deployment's authenticator returns no principal.
    const rejected = await fetch(base + '/interrupt', { method: 'POST', headers: sessionHeaders });
    expect(rejected.status).toBe(401);
    expect(calls.interrupt).toBe(0);
  } finally {
    await dispose();
  }
});

it('direct mode still requires the original Authorization header', async () => {
  const { base, calls, dispose } = await serve(false);
  try {
    const missing = await fetch(base + '/history', { headers: sessionHeaders });
    expect(missing.status).toBe(401);
    expect(calls.readHistory).toBe(0);

    const direct = await fetch(base + '/history', { headers: gatewayHeaders });
    expect(direct.status).toBe(401); // no client Authorization even with gateway marker

    const authorized = await fetch(base + '/history', {
      headers: { ...gatewayHeaders, authorization: 'Bearer client-token' },
    });
    expect(authorized.status).toBe(200);
    expect(calls.readHistory).toBe(1);
  } finally {
    await dispose();
  }
});
