import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { AgentArtsRuntimeApp, ProtocolHttpError } from '@huaweicloud/agentarts-sdk/sdk/runtime';
import {
  mountManagedChatHttp,
  type ManagedChatCallbackEvent,
  type ManagedChatHttpOptions,
} from '../../packages/agentarts-protocol-managed-chat/src/index.js';

async function serve(callbacks: Partial<ManagedChatHttpOptions> = {}) {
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

async function readQuestion(response: Response) {
  expect(response.status).toBe(200);
  const wire = await response.text();
  const question = wire.match(/^event: chat\.ask_user_question\ndata: (.+)$/m);
  expect(question).not.toBeNull();
  const requestId: string = JSON.parse(question![1]!).request_id;
  const paused = wire.match(/^event: chat\.invocation_paused\ndata: (.+)$/m);
  if (paused) expect(JSON.parse(paused[1]!).request_id).toBe(requestId);
  return requestId;
}

it.each([
  [401, 'AgentArts.03005001'],
  [404, 'AgentArts.03005002'],
  [500, 'AgentArts.03005003'],
] as const)('returns the Playground HTTP %i error envelope', async (status, errorCode) => {
  const host = await serve({
    startPlayground() {
      throw new ProtocolHttpError(status, 'CALLBACK_ERROR', 'private callback detail');
    },
  });
  try {
    const response = await host.post(
      'playground',
      { query: 'test' },
      status === 401 ? { authorization: '' } : {},
    );
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body).toMatchObject({
      error_code: errorCode,
      error_msg: expect.stringMatching(/\S/),
      code: status,
    });
    expect(JSON.stringify(body)).not.toContain('private callback detail');
  } finally {
    await host.close();
  }
});

it('leaves the Playground route unregistered when the adapter omits startPlayground', async () => {
  const host = await serve();
  try {
    expect((await host.post('playground', { query: 'test' })).status).toBe(404);
  } finally {
    await host.close();
  }
});

it('passes request headers to Playground and publishes only configured public error details', async () => {
  const host = await serve({
    playgroundErrorMessages: { playground_skill_not_found: 'Skill object was not found' },
    startPlayground(_body, _ctx, headers) {
      const code = headers?.['x-test-gateway-authorization'] === 'approved'
        ? 'playground_skill_not_found' : 'internal_error';
      throw new ProtocolHttpError(502, code, 'private upstream details');
    },
    startChat() {
      throw new ProtocolHttpError(502, 'playground_skill_not_found', 'private upstream details');
    },
  });
  try {
    const exposed = await host.post('playground', { query: 'test' }, { 'x-test-gateway-authorization': 'approved' });
    expect(exposed.status).toBe(502);
    expect(await exposed.json()).toEqual({
      code: 502, message: 'Bad Gateway', error_code: 'playground_skill_not_found', error_msg: 'Skill object was not found',
    });
    for (const route of ['playground', 'completions']) {
      const hidden = await host.post(route, { query: 'test' });
      expect(hidden.status).toBe(502);
      expect(await hidden.json()).toEqual({ code: 502, message: 'Bad Gateway' });
    }
  } finally {
    await host.close();
  }
});

it.each([false, true])(
  'resumes an ordinary question ID with Playground enabled=%s',
  async (enabled) => {
    const requestId = 'playground-question-12345678-1234-4234-8234-123456789abc';
    let turnId!: string;
    const answerQuestion = vi.fn<ManagedChatHttpOptions['answerQuestion']>((body, ctx) => {
      expect(body.request_id).toBe(requestId);
      expect(ctx.requestId).toBe(requestId);
      return {
        turnId,
        events: one({
          id: turnId,
          event: 'chat.final',
          data: { request_id: turnId, session_id: ctx.sessionId, content: 'ordinary answer' },
        }),
      };
    });
    const host = await serve({
      ...(enabled && {
        startPlayground() {
          throw new Error('Unexpected Playground start');
        },
      }),
      startChat(_body, ctx) {
        turnId = ctx.requestId;
        return one({
          id: turnId,
          event: 'chat.ask_user_question',
          data: {
            request_id: requestId,
            source: 'permission_interrupt',
            questions: [{ question: 'Continue?' }],
          },
        });
      },
      answerQuestion,
    });
    try {
      const issued = await readQuestion(
        await host.post('completions', { query: 'Ordinary question' }),
      );
      expect(issued).toBe(requestId);
      const resumed = await host.post('completions', {
        request_id: issued,
        source: 'permission_interrupt',
        status: 'skipped',
      });
      expect(resumed.status).toBe(200);
      expect(await resumed.text()).toContain('ordinary answer');
      expect(answerQuestion).toHaveBeenCalledTimes(1);
    } finally {
      await host.close();
    }
  },
);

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

it('redacts a resumed Playground error across approvals and releases the redactor at completion', async () => {
  const source = 'permission_interrupt' as const;
  const rawSignature = 'fixture%2Bsignature';
  const decodedSignature = 'fixture+signature';
  const url = `https://obs.example.test/review.zip?Signature=${rawSignature}`;
  let finish!: () => void;
  const executionDone = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let turnId!: string;
  let question = 'approval-1';
  const ask = (requestId: string) =>
    one({
      id: turnId,
      event: 'chat.ask_user_question',
      data: { request_id: requestId, source, questions: [{ question: 'Continue?' }] },
    });
  const host = await serve({
    authenticate: ({ headers }) => ({
      tenantId: 'tenant',
      subject: headers.authorization === 'Bearer other' ? 'other' : 'caller',
    }),
    startPlayground(_body, ctx) {
      turnId = ctx.requestId;
      return { events: ask(question), executionDone };
    },
    answerQuestion(body, ctx) {
      expect(ctx.principal.subject).toBe('caller');
      expect(ctx.sessionId).toBe('session');
      expect(body.request_id).toBe(question);
      expect(ctx.requestId).toBe(question);
      if (body.source !== source) {
        throw new ProtocolHttpError(404, 'QUESTION_NOT_FOUND', 'Question not found');
      }
      if (question === 'approval-1') {
        question = 'approval-2';
        return { turnId, events: ask(question), executionDone: Promise.resolve() };
      }
      question = '';
      // The Adapter may finish before the transport drains its final event.
      finish();
      return {
        turnId,
        events: one({
          id: turnId,
          event: 'chat.error',
          data: {
            request_id: turnId,
            session_id: ctx.sessionId,
            error: `Skill download failed: ${url}, raw=${rawSignature}, decoded=${decodedSignature}`,
          },
        }),
      };
    },
  });
  const answer = (requestId: string, headers?: Record<string, string>) =>
    host.post('completions', { request_id: requestId, source, status: 'skipped' }, headers);
  try {
    const first = await host.post('playground', {
      query: 'Run with a signed skill URL',
      skills: [{ obs: { name: 'review', obs_url: url } }],
    });
    const firstId = await readQuestion(first);
    expect(firstId).not.toBe('approval-1');
    const otherScopes: Record<string, string>[] = [
      { authorization: 'Bearer other' },
      { 'x-hw-agentarts-session-id': 'other-session' },
    ];
    for (const headers of otherScopes) {
      for (const requestId of [firstId, 'approval-1']) {
        const unrelated = await answer(requestId, headers);
        expect(unrelated.status).toBe(404);
        await unrelated.text();
      }
    }
    const secondId = await readQuestion(await answer(firstId));
    expect(secondId).not.toBe(firstId);
    const invalid = await host.post('completions', {
      request_id: secondId,
      source: 'confirm_interrupt',
      status: 'skipped',
    });
    expect(invalid.status).toBe(404);
    await invalid.text();
    const final = await answer('approval-2');
    expect(final.status).toBe(200);
    const wire = await final.text();
    expect(wire).toContain(`id: ${turnId}\nevent: chat.error`);
    expect(wire).toContain('Skill download failed: [REDACTED], raw=[REDACTED], decoded=[REDACTED]');
    expect(wire).not.toContain(rawSignature);
    expect(wire).not.toContain(decodedSignature);
    for (const requestId of [secondId, 'approval-2']) {
      const replay = await answer(requestId);
      expect(replay.status).toBe(404);
      await replay.text();
    }
  } finally {
    finish();
    await host.close();
  }
});

it('releases expired approvals from plain Playground streams and refuses late answers', async () => {
  const timeoutMs = 60_000;
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const signedUrl = 'https://obs.example.test/review.zip?Signature=expiry-fixture';
  const signals = new Map<string, AbortSignal>();
  const answerQuestion: NonNullable<ManagedChatHttpOptions['answerQuestion']> = vi.fn(
    (_body, ctx) =>
      one({
        event: 'chat.error',
        data: {
          session_id: ctx.sessionId,
          request_id: ctx.requestId,
          error: `Failed: ${signedUrl}`,
        },
      }),
  );
  const host = await serve({
    maxRequests: 1,
    playgroundQuestionTimeoutMs: timeoutMs,
    async *startPlayground(_body, ctx) {
      signals.set(ctx.sessionId, ctx.signal);
      const correlation = { session_id: ctx.sessionId, request_id: 'adapter-question' };
      yield {
        id: ctx.requestId,
        event: 'chat.invocation_paused',
        data: { ...correlation, awaiting_user_input: true },
      };
      yield {
        id: ctx.requestId,
        event: 'chat.ask_user_question',
        data: {
          ...correlation,
          source: 'permission_interrupt',
          questions: [{ question: 'Continue?' }],
        },
      };
    },
    answerQuestion,
  });
  const start = async (session: string) =>
    readQuestion(
      await host.post(
        'playground',
        { query: 'Continue?', skills: [{ obs: { name: 'review', obs_url: signedUrl } }] },
        { 'x-hw-agentarts-session-id': session },
      ),
    );
  const answer = (session: string, requestId: string) =>
    host.post(
      'completions',
      { request_id: requestId, status: 'skipped', source: 'permission_interrupt' },
      { 'x-hw-agentarts-session-id': session },
    );
  try {
    const first = await start('abandoned-1');
    const second = await start('abandoned-2');
    now += timeoutMs + 1;
    const fresh = await start('fresh');
    for (const [session, requestId] of [
      ['abandoned-1', first],
      ['abandoned-2', second],
    ] as const) {
      expect(signals.get(session)?.aborted).toBe(true);
      for (const id of [requestId, 'adapter-question']) {
        const late = await answer(session, id);
        expect(late.status).toBe(404);
        await late.text();
      }
    }
    expect(answerQuestion).not.toHaveBeenCalled();
    const active = await answer('fresh', fresh);
    expect(active.status).toBe(200);
    expect(await active.text()).toContain('Failed: [REDACTED]');
    expect(answerQuestion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ request_id: 'adapter-question' }),
      expect.objectContaining({ requestId: 'adapter-question', sessionId: 'fresh' }),
    );
  } finally {
    await host.close();
  }
});

it('applies host limits before launch and streams reasoning for an unsigned plugin', async () => {
  const plugin = {
    name: '@team/review',
    obs_url: 'https://bucket.example/plugin.zip?versionId=v1',
  };
  const limits = { maxPlugins: 1 };
  let calls = 0;
  const host = await serve({
    playgroundLimits: limits,
    async *startPlayground(body, ctx) {
      calls++;
      expect(body.plugins).toEqual([plugin]);
      const turn = { session_id: ctx.sessionId, request_id: ctx.requestId };
      yield {
        id: ctx.requestId,
        event: 'chat.reasoning',
        data: { ...turn, content: 'Checking files' },
      };
      yield { id: ctx.requestId, event: 'chat.final', data: { ...turn, content: 'Done' } };
    },
  });
  try {
    limits.maxPlugins = 2;
    for (const plugins of [
      [plugin, plugin],
      [{ ...plugin, obs_url: plugin.obs_url + '&Signature=secret' }],
    ]) {
      const rejected = await host.post('playground', {
        query: 'test',
        plugins,
        playgroundLimits: { maxPlugins: 50 },
      });
      expect(rejected.status).toBe(400);
      expect(await rejected.text()).not.toContain('secret');
    }
    expect(calls).toBe(0);
    const response = await host.post('playground', { query: 'test', plugins: [plugin] });
    expect(response.status).toBe(200);
    expect(await response.text()).toMatch(
      /event: chat\.reasoning[\s\S]*Checking files[\s\S]*event: chat\.final/,
    );
    expect(calls).toBe(1);
  } finally {
    await host.close();
  }
});

it('streams MCP and plugin tool lifecycles with distinct call IDs', async () => {
  const names = ['mcp__gateway-wqs__gaodemcp_maps_geo', 'code-linter.check'];
  const host = await serve({
    async *startPlayground(_body, ctx) {
      const turn = { session_id: ctx.sessionId, request_id: ctx.requestId };
      for (const [i, name] of names.entries()) {
        const tool_call_id = 'call-' + i;
        const ids = { ...turn, tool_name: name, tool_call_id };
        yield { event: 'chat.tool_call', data: { ...turn, tool_call: { name, tool_call_id } } };
        yield { event: 'chat.tool_update', data: { ...ids, status: 'in_progress' } };
        yield { event: 'chat.tool_result', data: { ...ids, result: 'ok' } };
      }
      yield { id: ctx.requestId, event: 'chat.final', data: { ...turn, content: 'Done' } };
    },
  });
  try {
    const response = await host.post('playground', { query: 'test' });
    expect(response.status).toBe(200);
    const wire = await response.text();
    const frames = [...wire.matchAll(/^event: (chat\.tool_\w+)\ndata: (.+)$/gm)].map(
      ([, event, data]) => ({ event, data: JSON.parse(data!) }),
    );
    expect(frames).toHaveLength(6);
    for (const [i, name] of names.entries()) {
      const tool_call_id = 'call-' + i;
      expect(frames.slice(i * 3, i * 3 + 3)).toMatchObject([
        { event: 'chat.tool_call', data: { tool_call: { name, tool_call_id } } },
        { event: 'chat.tool_update', data: { tool_name: name, tool_call_id, status: 'in_progress' } },
        { event: 'chat.tool_result', data: { tool_name: name, tool_call_id, result: 'ok' } },
      ]);
    }
    expect(wire).toContain('event: chat.final');
  } finally {
    await host.close();
  }
});
