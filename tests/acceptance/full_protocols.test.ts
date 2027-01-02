import { AguiExecutionError } from '../../packages/agentarts-protocol-agui/src/index.js';
import { RuntimeClient } from '@huaweicloud/agentarts-sdk/sdk/service';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { createServer, request as proxyRequest, type Server } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { AgentArtsRuntimeApp, AgentArtsRuntimeContext, Response, authenticateProtocol, FileProtocolStorage, MemoryProtocolStorage, ProtocolEventJournal, type ProtocolStorage, type ProtocolAuthenticator } from 'agentarts-sdk/sdk/runtime';
import { createAguiAgent, type AguiAgentOptions } from '../../packages/agentarts-protocol-agui/src/agent.js';
import { createA2aService, mountA2aHttp, type A2aServiceOptions } from '../../packages/agentarts-protocol-a2a/src/service.js';
import { A2aPushDispatcher } from '../../packages/agentarts-protocol-a2a/src/push.js';
const a2areq = createRequire(new URL('../../packages/agentarts-protocol-a2a/package.json', import.meta.url));
const aguireq = createRequire(new URL('../../packages/agentarts-protocol-agui/package.json', import.meta.url));
const sdk = await import(a2areq.resolve('@a2a-js/sdk'));
const grpc = await import(a2areq.resolve('@grpc/grpc-js'));
const grpcModel = await import(a2areq.resolve('@a2a-js/sdk/server/grpc'));
const a2aClient = await import(a2areq.resolve('@a2a-js/sdk/client'));
const agui = await import(aguireq.resolve('@ag-ui/core'));
const schemas = await import(aguireq.resolve('@ag-ui/core/schemas'));
const aguiClient = await import(aguireq.resolve('@ag-ui/client'));
const E = agui.EventType;
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const authenticate = ({ headers }: { headers: Readonly<Record<string, unknown>> }) => headers.authorization === 'Bearer alice'
  ? { tenantId: 'tenant', subject: 'alice' } : headers.authorization === 'Bearer bob' ? { tenantId: 'tenant', subject: 'bob' } : null;
function post(url: string, body: unknown, token = 'alice', headers: Record<string, string> = {}) {
  return fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'a2a-version': '1.0', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
}
function rpc(method: string, params: unknown) { return { jsonrpc: '2.0', id: 'full', method, params }; }
async function json(response: globalThis.Response): Promise<any> { return response.json(); }
async function frames(response: globalThis.Response): Promise<any[]> {
  expect(response.status).toBe(200);
  return (await response.text()).split('\n\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5).trim()));
}
const input = (runId: string, extra: Record<string, unknown> = {}) => ({ threadId: 'thread', runId, messages: [{ id: 'u', role: 'user', content: 'hello' }], ...extra });
async function aguiServer(execute: AguiAgentOptions['execute'], storage?: ProtocolStorage, extra: Partial<AguiAgentOptions> = {}) {
  const app = new AgentArtsRuntimeApp();
  app.use(createAguiAgent({ authenticate, execute, storage, ...extra }));
  const server = app.run('127.0.0.1', 0); await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ag-ui`;
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await app.shutdown(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };
  cleanup.push(close); return { url, app, close };
}
async function a2aServer(execute: A2aServiceOptions['execute'], extra: Partial<A2aServiceOptions> = {}, grpcUrl?: string, configureCard?: (card: A2aServiceOptions['agentCard']) => void) {
  const runtime = extra.runtime ?? new AgentArtsRuntimeApp();
  let listener: ReturnType<typeof createA2aService>['http'];
  const server = createServer((req, res) => listener(req, res)); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const agentCard = testCard(url, grpcUrl);
  configureCard?.(agentCard);
  const service = createA2aService({ runtime, agentCard, authenticate, execute, ...extra }); listener = service.http;
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await service.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };
  cleanup.push(close); return { runtime, service, url, close };
}
function testCard(url: string, grpcUrl?: string) {
  return sdk.AgentCard.fromJSON({ name: 'Full test', description: 'test', version: '1.0', supportedInterfaces: [
    { url: url + '/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
    { url: url + '/a2a/rest', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' },
    ...(grpcUrl ? [{ url: grpcUrl, protocolBinding: 'GRPC', protocolVersion: '1.0' }] : []),
  ], defaultInputModes: ['text/plain', 'image/png', 'application/json', 'application/octet-stream'], defaultOutputModes: ['text/plain', 'application/json', 'application/pdf'],
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'bearer' } } }, securityRequirements: [{ schemes: { bearer: { list: [] } } }], skills: [],
  });
}
function message(id = 'm', extra: Record<string, unknown> = {}) { return { messageId: id, role: 'ROLE_USER', parts: [{ text: 'hello' }], ...extra }; }

async function prefixGateway() {
  const { app, url } = await aguiServer((_input, context) => {
    context.emitText('hello');
  });
  const requests: Array<{
    method?: string;
    url?: string;
    headers: import('node:http').IncomingHttpHeaders;
  }> = [];
  const origin = new URL(url).origin;
  const prefix = '/runtimes/demo/invocations';
  const gateway = createServer((req, res) => {
    if (!req.url?.startsWith(prefix + '/')) {
      res.writeHead(404).end();
      return;
    }
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    // Model PREFIX_MATCH by forwarding only the portion after the configured prefix.
    const upstream = proxyRequest(
      origin + req.url.slice(prefix.length),
      { method: req.method, headers: req.headers },
      (response) => {
        res.writeHead(response.statusCode!, response.headers);
        response.pipe(res);
      },
    );
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        gateway.closeAllConnections();
        gateway.close(() => resolve());
      }),
  );
  const publicBase = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}${prefix}`;
  return { app, publicBase, prefix, origin, requests };
}

it.each(['JSONRPC', 'HTTP+JSON'] as const)(
  'RuntimeClient interoperates with the mounted %s and AG-UI services',
  async (binding) => {
    const { app, publicBase, prefix, requests } = await prefixGateway();
    mountA2aHttp(app, {
      authenticate,
      agentCard: testCard(publicBase),
      publicPathPrefix: prefix,
      execute: () => ({ state: sdk.TaskState.TASK_STATE_INPUT_REQUIRED }),
    });
    const client = new RuntimeClient({
      dataEndpoint: new URL(publicBase).origin,
      accessToken: 'alice',
    });
    const args = ['demo', 'platform-session'] as const;
    const options = { binding, endpoint: 'blue' };
    const card = await client.getA2aAgentCard(...args, options);
    expect(card.supportedInterfaces[0]?.url).toBe(publicBase + '/a2a');
    const params = {
      message: { messageId: 'm', role: 'ROLE_USER' as const, parts: [{ text: 'hello' }] },
    };
    const sent = await client.invokeA2a(...args, { method: 'SendMessage', params }, options);
    const id = sent.task!.id;
    const task = await client.invokeA2a(...args, { method: 'GetTask', params: { id } }, options);
    expect(task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
    const page = await client.invokeA2a(...args, { method: 'ListTasks', params: {} }, options);
    expect(page.tasks).toContainEqual(expect.objectContaining({ id }));
    const canceled = await client.invokeA2a(
      ...args,
      { method: 'CancelTask', params: { id } },
      options,
    );
    expect(canceled.status.state).toBe('TASK_STATE_CANCELED');
    const events = await client.invokeA2a(
      ...args,
      {
        method: 'SendStreamingMessage',
        params: { message: { ...params.message, messageId: 'stream' } },
      },
      options,
    );
    const updates = [];
    for await (const event of events) updates.push(event);
    expect(updates.at(-1)).toMatchObject({
      statusUpdate: { status: { state: 'TASK_STATE_INPUT_REQUIRED' } },
    });
    const run = await client.invokeAgui(
      ...args,
      {
        threadId: 'thread',
        runId: 'run',
        tools: [],
        context: [],
        messages: [{ id: 'u', role: 'user', content: 'hello' }],
      },
      options,
    );
    const output = [];
    for await (const event of run) output.push(event);
    expect(output).toContainEqual(
      expect.objectContaining({ type: 'TEXT_MESSAGE_CONTENT', delta: 'hello' }),
    );
    expect(output.at(-1)).toMatchObject({ type: 'RUN_FINISHED', threadId: 'thread', runId: 'run' });
    const routes =
      binding === 'JSONRPC'
        ? Array(5).fill('POST /a2a')
        : [
            'POST /a2a/rest/message:send',
            'GET /a2a/rest/tasks/' + id,
            'GET /a2a/rest/tasks',
            'POST /a2a/rest/tasks/' + id + ':cancel',
            'POST /a2a/rest/message:stream',
          ];
    expect(requests.map((r) => r.method + ' ' + r.url)).toEqual(
      ['GET /.well-known/agent-card.json', ...routes, 'POST /ag-ui'].map(
        (route) => route.replace(' /', ' /runtimes/demo/invocations/') + '?endpoint=blue',
      ),
    );
    const media = binding === 'JSONRPC' ? 'application/json' : 'application/a2a+json';
    for (const { headers } of requests) {
      expect(headers.authorization).toBe('Bearer alice');
      expect(headers['x-hw-agentarts-session-id']).toBe('platform-session');
    }
    for (const { headers } of requests.slice(0, -1)) expect(headers['a2a-version']).toBe('1.0');
    expect(requests.map(({ headers }) => headers.accept)).toEqual([
      'application/json', media, media, media, media, 'text/event-stream', 'text/event-stream',
    ]);
    expect(requests[1]!.headers['content-type']).toBe(media);
    expect(requests.at(-2)!.headers['content-type']).toBe(media);
    expect(requests.at(-1)!.headers['content-type']).toBe('application/json');
  },
);

it('serves A2A discovery, RPC, REST and AG-UI behind a PREFIX_MATCH gateway', async () => {
  const { app, publicBase, prefix, origin } = await prefixGateway();
  const rpcPath = '/agent/rpc';
  const restPath = '/agent/rest';
  const agentCard = testCard(publicBase);
  agentCard.supportedInterfaces[0]!.url = publicBase + rpcPath;
  agentCard.supportedInterfaces[1]!.url = publicBase + restPath;
  mountA2aHttp(app, {
    authenticate, execute: () => 'done', agentCard, rpcPath, restPath, publicPathPrefix: prefix,
  });

  const headers = { authorization: 'Bearer alice', 'a2a-version': '1.0' };
  const discovery = await fetch(publicBase + '/.well-known/agent-card.json', { headers });
  expect(discovery.status).toBe(200);
  const card = await json(discovery);
  const [rpcUrl, restUrl] = card.supportedInterfaces.map((item: { url: string }) => item.url);
  expect([rpcUrl, restUrl]).toEqual([publicBase + rpcPath, publicBase + restPath]);
  const sent = await json(await post(rpcUrl, rpc('SendMessage', { message: message() })));
  const taskId = sent.result.task.id;
  const task = await fetch(restUrl + '/tasks/' + taskId, { headers });
  expect(task.status).toBe(200);
  expect((await json(task)).id).toBe(taskId);
  const events = await frames(await post(publicBase + '/ag-ui', input('proxy-run')));
  expect(events[0]).toMatchObject({ type: 'RUN_STARTED', runId: 'proxy-run' });
  expect(events.at(-1)).toMatchObject({ type: 'RUN_FINISHED', runId: 'proxy-run' });
  expect((await fetch(origin + prefix + rpcPath)).status).toBe(404);
});

it('local encrypted storage persists across instances and serializes atomic updates', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agentarts-full-store-')); cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const key = new Uint8Array(32).fill(7);
  const store = new FileProtocolStorage(directory, { encryptionKey: key });
  await Promise.all(Array.from({ length: 20 }, () => store.update<{ count: number; secret: string }>('scope', 'key', value => ({ count: (value?.count ?? 0) + 1, secret: 'PRIVATE-STATE' }))));
  const reopened = new FileProtocolStorage(directory, { encryptionKey: key });
  expect(await reopened.get('scope', 'key')).toEqual({ count: 20, secret: 'PRIVATE-STATE' });
  expect(await reopened.get('other', 'key')).toBeUndefined();
  for (const file of await readdir(join(directory, 'agentarts-protocol-state'))) expect(await readFile(join(directory, 'agentarts-protocol-state', file), 'utf8')).not.toContain('PRIVATE-STATE');
});

it('event journal fanout is bounded and closing one subscription does not stop other readers', async () => {
  const journal = new ProtocolEventJournal<{ n: number }>(2);
  const one = journal.subscribe(); const two = journal.subscribe();
  journal.publish({ n: 1 }); expect((await one.next()).value).toEqual({ n: 1 });
  await one.return?.(); journal.publish({ n: 2 }); journal.publish({ n: 3 });
  await expect(two.next()).rejects.toMatchObject({ code: 'HISTORY_LOST' });
  const fresh = journal.subscribe(journal.sequence); const pending = fresh.next(); journal.publish({ n: 4 });
  expect((await pending).value).toEqual({ n: 4 }); journal.finish(); await fresh.return?.();
});

it.each(['sendMessageStream', 'resubscribe'] as const)(
  'releases the A2A %s subscription when a reader closes after the snapshot',
  async (method) => {
    const { ServerCallContext } = await import(a2areq.resolve('@a2a-js/sdk/server'));
    const context = new ServerCallContext({
      user: { isAuthenticated: true, userName: JSON.stringify(['tenant', 'alice']) },
    });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execute = vi.fn(async () => {
      await barrier;
      return 'done';
    });
    const { service } = await a2aServer(execute);
    const request = sdk.SendMessageRequest.fromJSON({
      message: message(),
      configuration: { returnImmediately: true },
    });
    try {
      const task = await service.handler.sendMessage(request, context);
      if (!('id' in task)) throw new Error('Expected an A2A task');
      const subscribe = sdk.SubscribeToTaskRequest.fromJSON({ id: task.id });
      // Exceed the journal's 16 concurrent readers with just one reader at a time.
      for (let i = 0; i < 17; i++) {
        const stream =
          method === 'sendMessageStream'
            ? service.handler.sendMessageStream(request, context)
            : service.handler.resubscribe(subscribe, context);
        const first = await stream.next();
        await stream.return();
        expect(sdk.StreamResponse.toJSON(first.value)).toMatchObject({ task: { id: task.id } });
      }
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      release();
    }
  },
);

it('full AGUI emits verified tools, state, reasoning, activity, subagents, custom and raw events', async () => {
  const { url } = await aguiServer(async (_input, context) => {
    context.emit({ type: E.STATE_SNAPSHOT, snapshot: { count: 1 } });
    context.emit({ type: E.STATE_DELTA, delta: [{ op: 'replace', path: '/count', value: 2 }] });
    const call = context.callTool('lookup', { query: 'hello' }); context.toolResult(call, 'found');
    context.emit({ type: E.STEP_STARTED, stepName: 'analysis' });
    context.emit({ type: E.REASONING_START, messageId: 'reason' });
    context.emit({ type: E.REASONING_MESSAGE_START, messageId: 'reason-message', role: 'reasoning' });
    context.emit({ type: E.REASONING_MESSAGE_CONTENT, messageId: 'reason-message', delta: 'checking' });
    context.emit({ type: E.REASONING_MESSAGE_END, messageId: 'reason-message' });
    context.emit({ type: E.REASONING_END, messageId: 'reason' });
    context.emit({ type: E.ACTIVITY_SNAPSHOT, messageId: 'activity', activityType: 'progress', content: { done: 1 } });
    context.emit({ type: E.ACTIVITY_DELTA, messageId: 'activity', activityType: 'progress', patch: [{ op: 'replace', path: '/done', value: 2 }] });
    context.emit({ type: E.SUBAGENT_STARTED, subagentRunId: 'child', name: 'worker' });
    context.emit({ type: E.TEXT_MESSAGE_START, messageId: 'child-message', role: 'assistant', subagentRunId: 'child' });
    context.emit({ type: E.TEXT_MESSAGE_CONTENT, messageId: 'child-message', delta: 'child output', subagentRunId: 'child' });
    context.emit({ type: E.TEXT_MESSAGE_END, messageId: 'child-message', subagentRunId: 'child' });
    context.emit({ type: E.SUBAGENT_FINISHED, subagentRunId: 'child' });
    context.emit({ type: E.STEP_FINISHED, stepName: 'analysis' });
    context.emit({ type: E.CUSTOM, name: 'business', value: { done: true } });
    context.emit({ type: E.RAW, event: { provider: 'test' } }); context.emitText('complete');
    return { result: { done: true } };
  });
  const events = await frames(await post(url, input('rich', { tools: [{ name: 'lookup', description: 'lookup', parameters: {} }] })));
  for (const event of events) expect(schemas.EventSchema.safeParse(event).success).toBe(true);
  expect(events.at(-1)).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'success' }, result: { done: true } });
  expect(events.some(event => event.type === 'SUBAGENT_FINISHED')).toBe(true);
});

it.each(['memory', 'file'])('AGUI replays a minimal failure when usage exceeds %s storage', async backend => {
  const dir = await mkdtemp(join(tmpdir(), 'agui-small-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const limits = { maxRecordBytes: 1024 };
  const store = backend === 'memory' ? new MemoryProtocolStorage(limits) : new FileProtocolStorage(dir, limits);
  const execute = vi.fn(() => {
    throw new AguiExecutionError({ code: 'MODEL_TIMEOUT', message: 'Too late',
      usage: Array.from({ length: 64 }, () => ({ inputTokens: 1 })) });
  });
  const first = await aguiServer(execute, store);
  const body = input('overflow');
  const error = (await frames(await post(first.url, body))).at(-1);
  expect(error).toEqual({ type: 'RUN_ERROR', code: 'EXECUTION_FAILED', message: 'Agent execution failed' });
  await first.close();
  const reopened = await aguiServer(execute, backend === 'memory' ? store : new FileProtocolStorage(dir, limits));
  expect((await frames(await post(reopened.url, body))).at(-1)).toEqual(error);
  expect(execute).toHaveBeenCalledTimes(1);
});

it('AGUI evicts old runs before dropping current usage at the thread node limit', async () => {
  const usage = Array.from({ length: 9000 }, () => ({ inputTokens: 1 }));
  const execute = vi.fn(() => { throw new AguiExecutionError({ code: 'MODEL_TIMEOUT', message: 'Timeout', usage }); });
  const { url } = await aguiServer(execute);
  for (const id of ['one', 'two', 'three', 'three', 'two']) {
    const error = (await frames(await post(url, input(id)))).at(-1);
    expect(error.code).toBe('MODEL_TIMEOUT');
    expect(error.usage).toHaveLength(9000);
  }
  expect(execute).toHaveBeenCalledTimes(3);
});

it('AGUI records per-run usage across interrupt, resume and replay without recounting', async () => {
  const usage = [{ model: 'alpha', inputTokens: 7, outputTokens: 4, totalTokens: 11,
    reasoningTokens: 2, cachedInputTokens: 3, cacheWriteInputTokens: 1 }];
  const execute = vi.fn<AguiAgentOptions['execute']>((_input, ctx) => {
    if (!ctx.resume.length) return { ...ctx.interrupt([{ id: 'ask', reason: 'approval' }]), usage };
    return { result: 'done', usage: [{ model: 'beta', outputTokens: 0 }, { model: 'alpha', inputTokens: 5 }] };
  });
  const { url } = await aguiServer(execute);
  const paused = input('pause-usage');
  const next = input('resume-usage', { resume: [{ interruptId: 'ask', status: 'resolved', payload: true }] });
  const first = (await frames(await post(url, paused))).at(-1);
  expect(first).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'interrupt' }, usage });
  const second = (await frames(await post(url, next))).at(-1);
  expect(second).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'success' }, result: 'done',
    usage: [{ model: 'beta', outputTokens: 0 }, { model: 'alpha', inputTokens: 5 }] });
  usage[0].inputTokens = 999;
  expect((await frames(await post(url, paused))).at(-1)).toEqual(first);
  expect((await frames(await post(url, next))).at(-1)).toEqual(second);
  expect(execute).toHaveBeenCalledTimes(2);
});

it('AGUI persists only verified public failures and usage when replayed after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agui-failure-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const first = await aguiServer((_input, ctx) => {
    ctx.emitText('partial');
    const usage = [{ inputTokens: 8, secret: 'private-extension' }];
    const error = new AguiExecutionError({ code: 'PROMPT_TIMEOUT', message: 'Request timed out.', usage });
    usage[0].inputTokens = 999;
    error.message = 'private-modification';
    error.cause = new Error('private-upstream');
    throw error;
  }, new FileProtocolStorage(directory));
  const body = input('public-error');
  const stream = await frames(await post(first.url, body));
  expect(stream.filter(e => ['RUN_ERROR', 'RUN_FINISHED'].includes(e.type))).toEqual([
    { type: 'RUN_ERROR', code: 'PROMPT_TIMEOUT', message: 'Request timed out.', usage: [{ inputTokens: 8 }] },
  ]);
  await first.close();
  const execute = vi.fn(() => {});
  const second = await aguiServer(execute, new FileProtocolStorage(directory));
  const replay = await frames(await post(second.url, body));
  expect(replay.at(-1)).toEqual(stream.at(-1));
  expect(JSON.stringify(replay)).not.toContain('private-');
  expect(execute).not.toHaveBeenCalled();
});

it('AGUI keeps unknown errors private and validates terminal usage and public errors', async () => {
  const { url } = await aguiServer(({ runId }) => {
    if (runId === 'bad-count') return { usage: [{ inputTokens: -1 }] };
    if (runId === 'bad-error') throw new AguiExecutionError({ code: 'bad code', message: 'secret' });
    if (runId === 'old') return { result: true };
    if (runId === 'cancel') return { outcome: { type: 'cancelled' }, usage: [{ outputTokens: 2 }] };
    throw Object.assign(new Error('secret'), { code: 'FORGED', usage: [{ inputTokens: 1 }] });
  });
  for (const id of ['bad-count', 'bad-error', 'ordinary']) {
    for (let i = 0; i < 2; i++) {
      expect((await frames(await post(url, input(id)))).at(-1)).toEqual({
        type: 'RUN_ERROR', code: 'EXECUTION_FAILED', message: 'Agent execution failed',
      });
    }
  }
  expect((await frames(await post(url, input('old')))).at(-1)).not.toHaveProperty('usage');
  expect((await frames(await post(url, input('cancel')))).at(-1)).toMatchObject({
    type: 'RUN_FINISHED', outcome: { type: 'cancelled' }, usage: [{ outputTokens: 2 }],
  });
});

it('AGUI interrupt/checkpoint/state survives reopening storage and resumes on a new run', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agentarts-agui-restart-')); cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const first = await aguiServer((_input, context) => {
    context.emit({ type: E.STATE_SNAPSHOT, snapshot: { stage: 'approval' } });
    return context.interrupt([{ id: 'approve', reason: 'approval', message: 'Continue?' }], { operation: 'purchase', amount: 10 });
  }, new FileProtocolStorage(directory));
  const paused = await frames(await post(first.url, input('pause')));
  expect(paused.at(-1)).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'interrupt' } }); await first.close();
  const execute = vi.fn((_input: unknown, context: any) => {
    expect(context.checkpoint).toEqual({ operation: 'purchase', amount: 10 });
    expect(context.state).toEqual({ stage: 'approval' }); expect(context.resume[0].payload).toBe(true);
    context.emitText('approved'); return { result: 'done' };
  });
  const second = await aguiServer(execute, new FileProtocolStorage(directory));
  expect((await post(second.url, input('incomplete'))).status).toBe(400);
  const resumed = await frames(await post(second.url, input('resume', { resume: [{ interruptId: 'approve', status: 'resolved', payload: true }] })));
  expect(resumed.at(-1)).toMatchObject({ type: 'RUN_FINISHED', result: 'done' }); expect(execute).toHaveBeenCalledOnce();
  const foreign = await frames(await post(second.url, input('foreign'), 'bob'));
  expect(foreign.at(-1).type).toBe('RUN_ERROR');
});

it('full AGUI preserves multimodal input and replays completion as idempotent snapshots', async () => {
  const execute = vi.fn((_input: unknown, context: any) => { context.emitText('answer'); });
  const { url } = await aguiServer(execute);
  const body = input('media', { messages: [{ id: 'u', role: 'user', content: [{ type: 'image', source: { type: 'file', value: 'provider-file', provider: 'test' } }] }] });
  await frames(await post(url, body)); const replay = await frames(await post(url, body));
  expect(replay.map(event => event.type)).toContain('MESSAGES_SNAPSHOT');
  expect(replay.some(event => event.type === 'TEXT_MESSAGE_CONTENT')).toBe(false); expect(execute).toHaveBeenCalledOnce();
  expect((execute.mock.calls[0]![0] as any).messages[0].content[0].source.value).toBe('provider-file');
});

it('full AGUI rejects an unbalanced producer sequence instead of reporting success', async () => {
  const { url } = await aguiServer((_input, context) => { context.emit({ type: E.TOOL_CALL_START, toolCallId: 'open', toolCallName: 'test' }); });
  const events = await frames(await post(url, input('invalid-output')));
  expect(events.at(-1).type).toBe('RUN_ERROR'); expect(events.some(event => event.type === 'RUN_FINISHED')).toBe(false);
});

it('A2A continues an input-required task with the same id and preserved checkpoint/history', async () => {
  const { url } = await a2aServer((_message, context) => context.checkpoint ? 'resumed' : { state: sdk.TaskState.TASK_STATE_INPUT_REQUIRED, checkpoint: { asked: true } });
  const first = await json(await post(url + '/a2a', rpc('SendMessage', { message: message() })));
  expect(first.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
  const second = await json(await post(url + '/a2a', rpc('SendMessage', { message: message('follow-up', { taskId: first.result.task.id }) })));
  expect(second.result.task.id).toBe(first.result.task.id); expect(second.result.task.status.state).toBe('TASK_STATE_COMPLETED');
  expect(second.result.task.history).toHaveLength(2); expect(second.result.task.artifacts[0].parts[0].text).toBe('resumed');
});

it('A2A accepts structured/file inputs and returns file artifacts without automatic URL access', async () => {
  const execute = vi.fn(async (_message: any, context: any) => {
    await context.emitArtifact(sdk.Artifact.fromJSON({ artifactId: 'file', parts: [{ raw: Buffer.from('PDF').toString('base64'), mediaType: 'application/pdf', filename: 'report.pdf' }] }));
  });
  const { url } = await a2aServer(execute);
  const body = message('attachments', { parts: [{ data: { query: 'hello' }, mediaType: 'application/json' }, { url: 'https://example.invalid/image.png', mediaType: 'image/png' }] });
  const response = await json(await post(url + '/a2a', rpc('SendMessage', { message: body })));
  expect(response.result.task.status.state).toBe('TASK_STATE_COMPLETED');
  expect(response.result.task.artifacts[0].parts[0]).toMatchObject({ mediaType: 'application/pdf', raw: Buffer.from('PDF').toString('base64') });
  expect(execute.mock.calls[0]![0].parts[1].content.value).toBe('https://example.invalid/image.png');
});

it('official REST and JSON-RPC bindings share task identity, results and ownership', async () => {
  const { url } = await a2aServer(() => 'cross-binding');
  const response = await json(await post(url + '/a2a/rest/message:send', { message: message() }, 'alice', { 'content-type': 'application/a2a+json' }));
  expect(response.task.status.state).toBe('TASK_STATE_COMPLETED');
  const fetched = await json(await post(url + '/a2a', rpc('GetTask', { id: response.task.id })));
  expect(fetched.result.id).toBe(response.task.id);
  const denied = await json(await post(url + '/a2a', rpc('GetTask', { id: response.task.id }), 'bob'));
  expect(denied.error.code).toBe(-32001);
});

it('A2A persisted task results can be read after the service restarts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agentarts-a2a-restart-')); cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const first = await a2aServer(() => 'persisted', { storage: new FileProtocolStorage(directory) });
  const created = await json(await post(first.url + '/a2a', rpc('SendMessage', { message: message() })));
  await first.close();
  const second = await a2aServer(() => 'must not rerun', { storage: new FileProtocolStorage(directory) });
  const fetched = await json(await post(second.url + '/a2a', rpc('GetTask', { id: created.result.task.id })));
  expect(fetched.result.artifacts[0].parts[0].text).toBe('persisted');
});

it.each([false, true])('official gRPC binding uses verified metadata (session isolation=%s)', async scoped => {
  const server = new grpc.Server();
  const port = await new Promise<number>((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error: Error | null, port: number) => error ? reject(error) : resolve(port)));
  cleanup.push(async () => { server.forceShutdown(); });
  const { service } = await a2aServer(() => 'grpc result', scoped ? sessionOptions : {}, `http://127.0.0.1:${port}`);
  server.addService(service.grpcDefinition, service.grpcService);
  const Client = grpc.makeGenericClientConstructor(grpcModel.A2AService, 'A2A');
  const client = new Client(`127.0.0.1:${port}`, grpc.credentials.createInsecure()); cleanup.push(async () => client.close());
  const metadata = new grpc.Metadata(); metadata.set('authorization', 'Bearer alice'); metadata.set('a2a-version', '1.0');
  metadata.set('x-hw-agentarts-session-id', 'first');
  const send = (): Promise<any> => new Promise((resolve, reject) => client.sendMessage(sdk.SendMessageRequest.fromJSON({ message: message() }), metadata, (error: Error | null, response: unknown) => error ? reject(error) : resolve(response)));
  const result = await send();
  expect(result.payload.value.status.state).toBe(sdk.TaskState.TASK_STATE_COMPLETED);
  expect((await send()).payload.value.id).toBe(result.payload.value.id);
  metadata.set('x-hw-agentarts-session-id', 'second');
  const second = await send();
  if (scoped) expect(second.payload.value.id).not.toBe(result.payload.value.id);
  else expect(second.payload.value.id).toBe(result.payload.value.id);
});

it('push config delivery reaches an explicitly allowlisted local receiver', async () => {
  const delivered: any[] = [];
  const receiver = createServer((req, res) => { let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => { delivered.push(JSON.parse(body)); res.end('ok'); }); });
  receiver.listen(0, '127.0.0.1'); await once(receiver, 'listening'); cleanup.push(() => new Promise<void>(resolve => receiver.close(() => resolve())));
  const callback = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  const { url, service } = await a2aServer(() => 'notify', { push: { allowedOrigins: [callback], allowLoopbackForTesting: true } });
  const created = await json(await post(url + '/a2a', rpc('SendMessage', { message: message(), configuration: { taskPushNotificationConfig: { url: callback + '/callback', token: 'test-token' } } })));
  expect(created.result.task.status.state).toBe('TASK_STATE_COMPLETED'); await service.close();
  expect(delivered.some(event => event.statusUpdate?.status?.state === 'TASK_STATE_COMPLETED')).toBe(true);
});

it('push destinations reject nonallowlisted, private, file and credential-bearing URLs by default', async () => {
  const dispatcher = new A2aPushDispatcher({ allowedOrigins: ['https://127.0.0.1'] });
  for (const url of ['https://127.0.0.1/private', 'https://169.254.169.254/latest', 'file:///etc/passwd', 'https://user:secret@127.0.0.1/'])
    await expect(dispatcher.validate(sdk.TaskPushNotificationConfig.fromJSON({ url }))).rejects.toThrow();
});

it.each([
  { parts: [{ text: 'x', data: {} }] }, { parts: [{ raw: '?' }] },
  { parts: [{ text: 123 }] }, { parts: [{ url: false }] }, { messageId: 123 },
])('A2A rejects malformed wire content before execution: %j', async patch => {
  const execute = vi.fn(() => 'bad'); const { url } = await a2aServer(execute);
  const response = await json(await post(url + '/a2a', rpc('SendMessage', { message: message('bad', patch) })));
  expect(response.error.code).toBe(-32602); expect(execute).not.toHaveBeenCalled();
});

it('A2A preserves null structured data and rejects unsupported MIME without execution', async () => {
  const execute = vi.fn((value: any) => { expect(value.parts[0].content).toEqual({ $case: 'data', value: null }); return 'ok'; });
  const { url } = await a2aServer(execute);
  const response = await json(await post(url + '/a2a', rpc('SendMessage', { message: message('null', { parts: [{ data: null }] }) })));
  expect(response.result.task.history[0].parts[0]).toHaveProperty('data', null);
  const rejected = await json(await post(url + '/a2a', rpc('SendMessage', { message: message('mime', { parts: [{ raw: 'YQ==', mediaType: 'video/mp4' }] }) })));
  expect(rejected.error).toBeDefined(); expect(execute).toHaveBeenCalledOnce();
});

it('A2A signs the final advertised capabilities and authenticates extended cards', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const signCard = sdk.generateAgentCardSignature(privateKey, { alg: 'ES256', kid: 'local-test', typ: 'JOSE' });
  let publicCard: A2aServiceOptions['agentCard'];
  const { url } = await a2aServer(() => 'ok', { signCard, extendedAgentCard: async principal => ({ ...publicCard, name: 'Private ' + principal.subject }) }, undefined, card => { publicCard = card; });
  const response = await fetch(url + '/.well-known/agent-card.json', { headers: { authorization: 'Bearer alice' } });
  const card = sdk.AgentCard.fromJSON(await response.json());
  await expect(sdk.verifyAgentCardSignature(async () => publicKey)(card)).resolves.toBeUndefined();
  expect(card.capabilities?.extendedAgentCard).toBe(true);
  const extended = await json(await post(url + '/a2a', rpc('GetExtendedAgentCard', {})));
  expect(extended.result.name).toBe('Private alice');
  expect((await fetch(url + '/.well-known/agent-card.json')).status).toBe(401);
});

it('A2A final storage failure returns an error rather than a successful working result', async () => {
  const memory = new MemoryProtocolStorage();
  let fail = true;
  const storage: ProtocolStorage = {
    get: memory.get.bind(memory), list: memory.list.bind(memory),
    update: async (scope, key, change) => memory.update(scope, key, previous => {
      const next = change(previous);
      if (fail && key.startsWith('task:') && previous && (next as any)?.owner === undefined) throw new Error('PRIVATE-DISK-FAILURE');
      return next;
    }),
  };
  const { url } = await a2aServer(() => 'ok', { storage });
  const response = await json(await post(url + '/a2a', rpc('SendMessage', { message: message() })));
  expect(response.error).toBeDefined(); expect(JSON.stringify(response)).not.toContain('PRIVATE-DISK-FAILURE');
  fail = false;
  const recovered = await json(await post(url + '/a2a', rpc('SendMessage', { message: message() })));
  expect(recovered.result.task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
  const continued = await json(await post(url + '/a2a', rpc('SendMessage', { message: message('retry', { taskId: recovered.result.task.id }) })));
  expect(continued.result.task.status.state).toBe('TASK_STATE_COMPLETED');
});

it('AGUI accepts frontend tool results on the next run and expands official chunk events', async () => {
  const { url } = await aguiServer((value, context) => {
    expect(value.messages.at(-1)?.role).toBe('tool');
    context.emit({ type: E.TEXT_MESSAGE_CHUNK, messageId: 'chunked', role: 'assistant', delta: 'answer' });
    context.emit({ type: E.TOOL_CALL_CHUNK, toolCallId: 'chunk-tool', toolCallName: 'lookup', delta: '{}' });
  });
  const events = await frames(await post(url, input('tool-result', { messages: [
    { id: 'assistant', role: 'assistant', toolCalls: [{ id: 'lookup', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
    { id: 'tool', role: 'tool', toolCallId: 'lookup', content: 'found' },
  ] })));
  expect(events.at(-1).type).toBe('RUN_FINISHED');
  expect(events.some(event => event.type === 'TEXT_MESSAGE_CONTENT' && event.delta === 'answer')).toBe(true);
  expect(events.some(event => event.type === 'TOOL_CALL_END')).toBe(true);
});

it('AGUI same-run concurrency cannot execute twice', async () => {
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const execute = vi.fn(async (_value, context) => { await barrier; context.emitText('once'); });
  const { url } = await aguiServer(execute);
  const first = await post(url, input('race'));
  try { expect((await post(url, input('race'))).status).toBe(409); }
  finally { release(); }
  expect((await frames(first)).at(-1).type).toBe('RUN_FINISHED'); expect(execute).toHaveBeenCalledOnce();
});

it('AGUI invalid state patch cannot commit success or mutate object prototypes', async () => {
  const { url } = await aguiServer((_value, context) => context.emit({ type: E.STATE_DELTA, delta: [{ op: 'add', path: '/__proto__/polluted', value: true }] }));
  const events = await frames(await post(url, input('unsafe-patch')));
  expect(events.at(-1).type).toBe('RUN_ERROR'); expect(({} as any).polluted).toBeUndefined();
});

it('storage capacity and encryption failures preserve existing records', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agentarts-storage-limits-')); cleanup.push(() => rm(directory, { recursive: true, force: true }));
  for (const store of [new MemoryProtocolStorage({ maxRecords: 1 }), new FileProtocolStorage(directory, { maxRecords: 1, encryptionKey: new Uint8Array(32).fill(1) })]) {
    await store.update('scope', 'one', () => ({ intact: true }));
    await expect(store.update('scope', 'two', () => ({ overflow: true }))).rejects.toThrow();
    await expect(store.update('scope', 'one', () => JSON.parse('{"__proto__":{"polluted":true}}'))).rejects.toThrow();
    expect(await store.get('scope', 'one')).toEqual({ intact: true });
  }
  await expect(new FileProtocolStorage(directory, { encryptionKey: new Uint8Array(32).fill(2) }).get('scope', 'one')).rejects.toThrow();
});

it('official AGUI client applies shared state and tools from the full producer', async () => {
  const { url } = await aguiServer((_input, context) => {
    context.emit({ type: E.STATE_SNAPSHOT, snapshot: { count: 1 } });
    const id = context.callTool('lookup', { query: 'hello' }); context.toolResult(id, 'found'); context.emitText('answer');
  });
  const client = new aguiClient.HttpAgent({ url, headers: { authorization: 'Bearer alice' }, threadId: 'official-full', messages: [{ id: 'user', role: 'user', content: 'hello' }] });
  await client.runAgent({ runId: 'official', tools: [{ name: 'lookup', description: 'lookup', parameters: {} }] });
  expect(client.state).toEqual({ count: 1 });
  expect(client.messages.some((value: any) => value.role === 'tool' && value.content === 'found')).toBe(true);
  expect(client.messages.some((value: any) => value.role === 'assistant' && value.content === 'answer')).toBe(true);
});

it('official A2A discovery client invokes the full service and lists artifacts', async () => {
  const { url } = await a2aServer(() => 'official full');
  const fetchImpl: typeof fetch = (url, init) => { const headers = new Headers(init?.headers); headers.set('authorization', 'Bearer alice'); return fetch(url, { ...init, headers }); };
  const client = await new a2aClient.ClientFactory({ transports: [new a2aClient.JsonRpcTransportFactory({ fetchImpl })], cardResolver: new a2aClient.DefaultAgentCardResolver({ fetchImpl }), clientConfig: { polling: false } }).createFromUrl(url);
  const task = await client.sendMessage(sdk.SendMessageRequest.fromJSON({ message: message() }));
  const list = await client.listTasks(sdk.ListTasksRequest.fromJSON({ includeArtifacts: true }));
  expect(list.tasks[0]?.id).toBe(task.id); expect(list.tasks[0]?.artifacts[0]?.parts[0]?.content?.value).toBe('official full');
});

it('required A2A extensions are negotiated before executor admission', async () => {
  const execute = vi.fn((_message, context) => { expect(context.extensions).toEqual(['urn:test:extension']); return 'extended'; });
  const { url } = await a2aServer(execute, {}, undefined, card => { card.capabilities = { streaming: true, pushNotifications: false, extendedAgentCard: false, extensions: [{ uri: 'urn:test:extension', required: true, description: '', params: undefined }] }; });
  const missing = await json(await post(url + '/a2a', rpc('SendMessage', { message: message('missing') })));
  expect(missing.error).toBeDefined(); expect(execute).not.toHaveBeenCalled();
  const accepted = await json(await post(url + '/a2a', rpc('SendMessage', { message: message('accepted') }), 'alice', { 'a2a-extensions': 'urn:test:extension' }));
  expect(accepted.result.task.status.state).toBe('TASK_STATE_COMPLETED'); expect(execute).toHaveBeenCalledOnce();
});

it('push configuration CRUD paginates and denies foreign identities', async () => {
  const { url } = await a2aServer(() => 'config', { push: { allowedOrigins: ['http://127.0.0.1:1'], allowLoopbackForTesting: true, timeoutMs: 50 } });
  const created = await json(await post(url + '/a2a', rpc('SendMessage', { message: message() })));
  const taskId = created.result.task.id;
  for (const id of ['a', 'b', 'c']) {
    const value = await json(await post(url + '/a2a', rpc('CreateTaskPushNotificationConfig', { taskId, id, url: 'http://127.0.0.1:1/callback' })));
    expect(value.result.id).toBe(id);
  }
  const first = await json(await post(url + '/a2a', rpc('ListTaskPushNotificationConfigs', { taskId, pageSize: 2 })));
  expect(first.result.configs.map((value: any) => value.id)).toEqual(['a', 'b']);
  const second = await json(await post(url + '/a2a', rpc('ListTaskPushNotificationConfigs', { taskId, pageSize: 2, pageToken: first.result.nextPageToken })));
  expect(second.result.configs.map((value: any) => value.id)).toEqual(['c']);
  const restPage = await json(await fetch(`${url}/a2a/rest/tasks/${taskId}/pushNotificationConfigs?pageSize=2&pageToken=${first.result.nextPageToken}`, { headers: { authorization: 'Bearer alice', 'a2a-version': '1.0' } }));
  expect(restPage.configs.map((value: any) => value.id)).toEqual(['c']);
  expect((await fetch(`${url}/a2a/rest/tasks?includeArtifacts=invalid`, { headers: { authorization: 'Bearer alice', 'a2a-version': '1.0' } })).status).toBe(400);
  const denied = await json(await post(url + '/a2a', rpc('GetTaskPushNotificationConfig', { taskId, id: 'a' }), 'bob')); expect(denied.error.code).toBe(-32001);
  await post(url + '/a2a', rpc('DeleteTaskPushNotificationConfig', { taskId, id: 'a' }));
  const absent = await json(await post(url + '/a2a', rpc('GetTaskPushNotificationConfig', { taskId, id: 'a' }))); expect(absent.error).toBeDefined();
});

it('paused A2A conversation resumes after reopening the local store', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agentarts-paused-restart-')); cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const first = await a2aServer(() => ({ state: sdk.TaskState.TASK_STATE_INPUT_REQUIRED, checkpoint: { stage: 'approve' } }), { storage: new FileProtocolStorage(directory) });
  const created = await json(await post(first.url + '/a2a', rpc('SendMessage', { message: message('first') }))); await first.close();
  const second = await a2aServer((_message, context) => { expect(context.checkpoint).toEqual({ stage: 'approve' }); return 'resumed after restart'; }, { storage: new FileProtocolStorage(directory) });
  const resumed = await json(await post(second.url + '/a2a', rpc('SendMessage', { message: message('continue', { taskId: created.result.task.id }) })));
  expect(resumed.result.task.status.state).toBe('TASK_STATE_COMPLETED'); expect(resumed.result.task.history).toHaveLength(2);
});

it('full A2A and AGUI share capacity and cancellation holds it through actual cleanup', async () => {
  const runtime = new AgentArtsRuntimeApp({ maxConcurrency: 1 });
  let cleanupStarted!: () => void; const cleaning = new Promise<void>(resolve => { cleanupStarted = resolve; });
  let finishCleanup!: () => void; const cleaned = new Promise<void>(resolve => { finishCleanup = resolve; });
  const { url } = await a2aServer(async (_message, context) => {
    await new Promise<void>(resolve => { if (context.signal.aborted) resolve(); else context.signal.addEventListener('abort', () => resolve(), { once: true }); });
    cleanupStarted(); await cleaned;
  }, { runtime });
  runtime.use(createAguiAgent({ authenticate, execute: (_input, context) => { context.emitText('available'); } }));
  const server = runtime.run('127.0.0.1', 0); await once(server, 'listening');
  cleanup.push(async () => { finishCleanup(); await runtime.shutdown(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const aguiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ag-ui`;
  const created = await json(await post(url + '/a2a', rpc('SendMessage', { message: message(), configuration: { returnImmediately: true } })));
  expect((await post(aguiUrl, input('busy'))).status).toBe(503);
  const cancelled = post(url + '/a2a', rpc('CancelTask', { id: created.result.task.id }));
  await cleaning;
  try { expect((await post(aguiUrl, input('cleaning'))).status).toBe(503); }
  finally { finishCleanup(); }
  expect((await json(await cancelled)).result.status.state).toBe('TASK_STATE_CANCELED');
  expect((await frames(await post(aguiUrl, input('free')))).at(-1).type).toBe('RUN_FINISHED');
});

it('AGUI releases failed storage ownership after the backend recovers', async () => {
  const memory = new MemoryProtocolStorage(); let fail = true;
  const storage: ProtocolStorage = { get: memory.get.bind(memory), list: memory.list.bind(memory), update: async (scope, key, change) => memory.update(scope, key, previous => {
    const next = change(previous); if (fail && previous && (next as any)?.owner === undefined) throw new Error('disk unavailable'); return next;
  }) };
  const { url } = await aguiServer((_input, context) => { context.emitText('ok'); }, storage);
  expect((await frames(await post(url, input('failed')))).at(-1).type).toBe('RUN_ERROR');
  fail = false;
  expect((await frames(await post(url, input('recovered')))).at(-1).type).toBe('RUN_FINISHED');
});

it('A2A status messages preserve structured null and returned artifacts replace matching ids', async () => {
  const { url } = await a2aServer(async (_message, context) => {
    await context.emitArtifact(sdk.Artifact.fromJSON({ artifactId: 'same', parts: [{ text: 'draft' }] }));
    const status = sdk.Message.fromJSON({ messageId: 'status', role: 'ROLE_AGENT', parts: [{ text: 'done' }] });
    status.parts[0]!.content = { $case: 'data', value: null };
    context.setStatus(sdk.TaskState.TASK_STATE_COMPLETED, status);
    return { artifacts: [sdk.Artifact.fromJSON({ artifactId: 'same', parts: [{ text: 'final' }] })] };
  });
  const response = await json(await post(url + '/a2a', rpc('SendMessage', { message: message() })));
  expect(response.result.task.status.message.parts[0]).toHaveProperty('data', null);
  expect(response.result.task.artifacts).toHaveLength(1); expect(response.result.task.artifacts[0].parts[0].text).toBe('final');
});

it('A2A rejects malformed returned artifacts without reporting successful completion', async () => {
  const { url } = await a2aServer(() => ({ artifacts: [sdk.Artifact.fromJSON({ artifactId: 'empty', parts: [] })] }));
  const response = await json(await post(url + '/a2a', rpc('SendMessage', { message: message() })));
  expect(response.result.task.status.state).toBe('TASK_STATE_FAILED'); expect(response.result.task.artifacts ?? []).toHaveLength(0);
});

it('orphaned A2A execution requires explicit continuation and never automatically repeats side effects', async () => {
  const storage = new MemoryProtocolStorage();
  const scope = createHash('sha256').update(JSON.stringify(['a2a:agent', 'tenant', 'alice'])).digest('hex');
  await storage.update(scope, 'task:orphan', () => ({
    task: sdk.Task.toJSON(sdk.Task.fromJSON({ id: 'orphan', contextId: 'context', status: { state: 'TASK_STATE_WORKING', timestamp: new Date().toISOString() }, history: [message('before-crash')] })),
    owner: 'previous-process', checkpoint: { payment: 'already-issued' }, configs: [], requests: ['before-crash'],
  }));
  const execute = vi.fn((_message, context) => { expect(context.checkpoint).toEqual({ payment: 'already-issued' }); return 'continued'; });
  const { url } = await a2aServer(execute, { storage });
  const recovered = await json(await post(url + '/a2a', rpc('GetTask', { id: 'orphan' })));
  expect(recovered.result.status.state).toBe('TASK_STATE_INPUT_REQUIRED'); expect(execute).not.toHaveBeenCalled();
  const continued = await json(await post(url + '/a2a', rpc('SendMessage', { message: message('after-crash', { taskId: 'orphan' }) })));
  expect(continued.result.task.status.state).toBe('TASK_STATE_COMPLETED'); expect(execute).toHaveBeenCalledOnce();
});

it('A2A JSON-RPC, REST and gRPC do not serialize storage-provider exception messages', async () => {
  const storage: ProtocolStorage = {
    get: async () => { throw new Error('PRIVATE-SECRET-/private/backend/path'); },
    update: async () => { throw new Error('PRIVATE-SECRET'); }, list: async () => { throw new Error('PRIVATE-SECRET'); },
  };
  const server = new grpc.Server();
  const port = await new Promise<number>((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error: Error | null, port: number) => error ? reject(error) : resolve(port)));
  cleanup.push(async () => server.forceShutdown());
  const { url, service } = await a2aServer(() => 'never', { storage }, `http://127.0.0.1:${port}`);
  server.addService(service.grpcDefinition, service.grpcService);
  const rpcResponse = await json(await post(url + '/a2a', rpc('GetTask', { id: 'id' })));
  expect(rpcResponse.error).toBeDefined(); expect(JSON.stringify(rpcResponse)).not.toContain('PRIVATE-SECRET');
  const rest = await fetch(url + '/a2a/rest/tasks/id', { headers: { authorization: 'Bearer alice', 'a2a-version': '1.0' } });
  expect(rest.status).toBe(500); expect(await rest.text()).not.toContain('PRIVATE-SECRET');
  const Client = grpc.makeGenericClientConstructor(grpcModel.A2AService, 'A2A');
  const client = new Client(`127.0.0.1:${port}`, grpc.credentials.createInsecure()); cleanup.push(async () => client.close());
  const metadata = new grpc.Metadata(); metadata.set('authorization', 'Bearer alice'); metadata.set('a2a-version', '1.0');
  const error: any = await new Promise(resolve => client.getTask(sdk.GetTaskRequest.fromJSON({ id: 'id' }), metadata, (error: unknown) => resolve(error)));
  expect(error).toBeTruthy(); expect(error.details).not.toContain('PRIVATE-SECRET');
});

it('routing tenants are propagated consistently through JSON-RPC, REST and gRPC contexts', async () => {
  const server = new grpc.Server();
  const port = await new Promise<number>((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error: Error | null, port: number) => error ? reject(error) : resolve(port)));
  cleanup.push(async () => server.forceShutdown());
  const { url, service } = await a2aServer(() => 'routed', {}, `http://127.0.0.1:${port}`, card => { for (const endpoint of card.supportedInterfaces) endpoint.tenant = 'route'; });
  server.addService(service.grpcDefinition, service.grpcService);
  const viaRpc = await json(await post(url + '/a2a', rpc('SendMessage', { tenant: 'route', message: message('rpc-route') })));
  expect(viaRpc.result.task.status.state).toBe('TASK_STATE_COMPLETED');
  const viaRest = await json(await post(url + '/a2a/rest/route/message:send', { message: message('rest-route') }));
  expect(viaRest.task.status.state).toBe('TASK_STATE_COMPLETED');
  const Client = grpc.makeGenericClientConstructor(grpcModel.A2AService, 'A2A');
  const client = new Client(`127.0.0.1:${port}`, grpc.credentials.createInsecure()); cleanup.push(async () => client.close());
  const metadata = new grpc.Metadata(); metadata.set('authorization', 'Bearer alice'); metadata.set('a2a-version', '1.0');
  const viaGrpc: any = await new Promise((resolve, reject) => client.sendMessage(sdk.SendMessageRequest.fromJSON({ tenant: 'route', message: message('grpc-route') }), metadata, (error: Error | null, result: unknown) => error ? reject(error) : resolve(result)));
  expect(viaGrpc.payload.value.status.state).toBe(sdk.TaskState.TASK_STATE_COMPLETED);
});

it('mounts A2A HTTP alongside AG-UI, isolates request limits and disposes the A2A route group', async () => {
  const app = new AgentArtsRuntimeApp({ maxConcurrency: 2, maxProtocolRequests: 1 });
  const server = app.run('127.0.0.1', 0);
  cleanup.push(async () => {
    server.closeAllConnections();
    await app.shutdown();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let finishAgui!: () => void;
  const aguiWait = new Promise<void>(resolve => { finishAgui = resolve; });
  let finishA2a!: () => void;
  const a2aWait = new Promise<void>(resolve => { finishA2a = resolve; });
  const aguiRegistration = app.registerProtocol(createAguiAgent({
    authenticate, maxRequests: 1,
    async execute(_input, context) {
      context.emitText('AG-UI working');
      await aguiWait;
      return { result: 'AG-UI complete' };
    },
  }));
  const options: Omit<A2aServiceOptions, 'runtime'> = {
    authenticate, agentCard: testCard(url), maxRequests: 1,
    async execute(message, context) {
      if (message.messageId === 'held') {
        await Promise.race([a2aWait, new Promise<void>(resolve => {
          if (context.signal.aborted) resolve();
          else context.signal.addEventListener('abort', () => resolve(), { once: true });
        })]);
      }
      return 'A2A complete';
    },
  };
  const registration = mountA2aHttp(app, options);
  const headers = { authorization: 'Bearer alice', 'a2a-version': '1.0' };
  try {
    const card = await json(await fetch(url + '/.well-known/agent-card.json', { headers }));
    expect(card.supportedInterfaces.map((entry: { url: string }) => entry.url)).toEqual([url + '/a2a', url + '/a2a/rest']);
    const sent = await json(await post(card.supportedInterfaces[0].url, rpc('SendMessage', { message: message() })));
    const taskPath = card.supportedInterfaces[1].url + '/tasks/' + sent.result.task.id;
    expect((await fetch(taskPath, { headers })).status).toBe(200);
    expect((await post(taskPath + ':cancel', {})).status).not.toBe(404);
    expect((await fetch(url + '/a2a/rest-other', { headers })).status).toBe(404);
    expect(() => app.registerHttpProtocol({
      routes: [{ path: '/free', methods: ['GET'] }, { path: '/a2a/rest/conflict', methods: ['GET'] }],
      maxRequests: 1,
      handleHttp() {},
    })).toThrow(/Conflicting/);
    expect((await fetch(url + '/free')).status).toBe(404);

    const stream = await post(url + '/a2a/rest/message:stream', { message: message('held') });
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    expect((await post(url + '/a2a', rpc('ListTasks', {}))).status).toBe(503);

    const ui = await post(url + '/ag-ui', input('held-agui'));
    expect(ui.headers.get('content-type')).toContain('text/event-stream');
    expect((await post(url + '/ag-ui', input('excess-agui'))).status).toBe(503);
    expect(() => app.acquireSlot()).toThrow();
    finishA2a();
    expect(await frames(stream)).not.toHaveLength(0);
    await vi.waitFor(async () => {
      expect((await post(url + '/a2a', rpc('ListTasks', {}))).status).toBe(200);
    });

    await registration.dispose();
    for (const path of ['/.well-known/agent-card.json', '/a2a', '/a2a/rest/tasks/old']) {
      expect((await fetch(url + path, { headers })).status).toBe(404);
    }
    expect((await fetch(url + '/ping')).status).toBe(200);
    mountA2aHttp(app, options);
    await registration.dispose();
    expect((await post(url + '/a2a', rpc('ListTasks', {}))).status).toBe(200);
    finishAgui();
    expect((await frames(ui)).at(-1)?.type).toBe(E.RUN_FINISHED);
    await aguiRegistration.dispose();
    expect((await post(url + '/ag-ui', input('removed'))).status).toBe(404);
  } finally {
    finishA2a();
    finishAgui();
  }
});

it('withdraws AG-UI while awaiting an open run and releases its shared execution slot', async () => {
  const app = new AgentArtsRuntimeApp({ maxConcurrency: 1 });
  const server = app.run('127.0.0.1', 0);
  cleanup.push(async () => {
    server.closeAllConnections();
    await app.shutdown();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let abortObserved!: () => void;
  const aborted = new Promise<void>(resolve => { abortObserved = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const handle = app.registerProtocol(createAguiAgent({
    authenticate,
    async execute(_input, context) {
      context.signal.addEventListener('abort', abortObserved, { once: true });
      context.emitText('working');
      await gate;
    },
  }));
  try {
    const stream = await post(url + '/ag-ui', input('disposing'));
    expect(stream.status).toBe(200);
    const disposal = handle.dispose();
    expect(handle.dispose()).toBe(disposal);
    await aborted;
    expect((await post(url + '/ag-ui', input('new'))).status).toBe(404);
    expect(() => app.acquireSlot()).toThrow();
    expect(() => app.use(createAguiAgent({ authenticate, execute() {} }))).toThrow();
    release();
    await disposal;
    expect((await frames(stream)).at(-1)).toMatchObject({ type: E.RUN_FINISHED, outcome: { type: 'cancelled' } });
    app.acquireSlot().release();
    app.use(createAguiAgent({ authenticate, execute() {} }));
    await disposal;
    expect((await frames(await post(url + '/ag-ui', input('replacement')))).at(-1)?.type).toBe(E.RUN_FINISHED);
  } finally {
    release();
  }
});

it.each([
  ['a2a', false], ['agui', false], ['a2a', true], ['agui', true],
] as const)('isolates shared authentication when %s saturates first (standalone A2A: %s)', async (first, standalone) => {
  const app = new AgentArtsRuntimeApp({ maxConcurrency: 1 });
  const server = app.run('127.0.0.1', 0);
  cleanup.push(async () => {
    server.closeAllConnections();
    await app.shutdown();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const blocked = { a2a: 0, agui: 0 };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const shared: ProtocolAuthenticator = async request => {
    const side = request.headers['x-test-slow-auth'];
    if (side === 'a2a' || side === 'agui') {
      blocked[side]++;
      await gate;
    }
    return authenticate(request);
  };
  const a2aUrl = standalone
    ? (await a2aServer(() => 'ok', { authenticate: shared, runtime: app })).url
    : url;
  if (!standalone) mountA2aHttp(app, { authenticate: shared, agentCard: testCard(url), execute: () => 'ok' });
  app.use(createAguiAgent({ authenticate: shared, maxRequests: 64, execute() {} }));
  const requests: Array<Promise<unknown>> = [];
  const request = (side: 'a2a' | 'agui', index: number, slow = false, signal = AbortSignal.timeout(8000)) => {
    const path = side === 'a2a' ? '/.well-known/agent-card.json' : '/ag-ui';
    const headers = { authorization: 'Bearer alice', 'content-type': 'application/json',
      ...(slow ? { 'x-test-slow-auth': side } : {}) };
    return fetch((side === 'a2a' ? a2aUrl : url) + path, {
      headers, signal,
      ...(side === 'agui' ? { method: 'POST', body: JSON.stringify({
        ...input(`auth-${index}`), threadId: `auth-${index}`,
      }) } : {}),
    });
  };
  const second = first === 'a2a' ? 'agui' : 'a2a';
  const aborted = new AbortController();
  try {
    for (let index = 0; index < 32; index++) {
      requests.push(request(first, index, true, index === 0 ? aborted.signal : undefined)
        .then(response => response.text(), () => undefined));
    }
    await vi.waitFor(() => expect(blocked[first]).toBe(32), { timeout: 3000 });
    aborted.abort();
    const refused = await request(first, 100);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: 'AUTHENTICATION_CAPACITY' });

    const otherProtocol = await request(second, 101);
    expect(otherProtocol.status).toBe(200);
    await otherProtocol.text();

    for (let index = 0; index < 32; index++) {
      requests.push(request(second, index + 200, true).then(response => response.text(), () => undefined));
    }
    await vi.waitFor(() => expect(blocked[second]).toBe(32), { timeout: 3000 });
    await expect(authenticateProtocol({
      headers: { authorization: 'Bearer alice' }, signal: AbortSignal.timeout(5000),
    }, shared))
      .rejects.toMatchObject({ code: 'AUTHENTICATION_CAPACITY' });
    app.acquireSlot().release();
  } finally {
    release();
    await Promise.all(requests);
  }
  const recovered = await request(first, 102);
  expect(recovered.status).toBe(200);
  await recovered.text();
});

it.each(['a2a-http', 'ag-ui'] as const)('preserves all 64 provider slots for %s and restores them after its peer is disposed', async protocol => {
  const app = new AgentArtsRuntimeApp();
  const peer = protocol === 'ag-ui' ? 'a2a-http' : 'ag-ui';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const provider: ProtocolAuthenticator = async () => {
    await gate;
    return { tenantId: 'tenant', subject: 'test' };
  };
  const register = (kind: typeof protocol) => app.registerProtocol({
    authentication: { authenticate: provider, protocol: kind },
    routes: [{ path: '/' + kind, methods: ['GET'] }],
    async handle() { return new Response(); },
  });
  register(protocol);
  await register(peer).dispose();
  const request = { headers: {}, signal: AbortSignal.timeout(5000) };
  const admitted = Array.from({ length: 64 }, () => authenticateProtocol(request, provider, 5000, protocol));
  try {
    await expect(authenticateProtocol(request, provider, 5000, protocol))
      .rejects.toMatchObject({ code: 'AUTHENTICATION_CAPACITY' });
  } finally {
    release();
    expect(await Promise.all(admitted)).toHaveLength(64);
    await app.shutdown();
  }
});

it('reclaims every route and returns the original error when protocol shutdown fails', async () => {
  const app = new AgentArtsRuntimeApp();
  const server = app.run('127.0.0.1', 0);
  cleanup.push(async () => {
    server.closeAllConnections();
    await app.shutdown();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const error = new Error('failed teardown');
  const routes = ['/first', '/second'].map(path => ({ path, methods: ['GET'] }));
  let entered!: () => void;
  const handling = new Promise<void>(resolve => { entered = resolve; });
  const handle = app.registerProtocol({
    routes,
    async handle(request) {
      entered();
      if (!request.signal.aborted) await once(request.signal, 'abort');
      return new Response();
    },
    async shutdown() { throw error; },
  });
  const pending = fetch(url + '/first', { signal: AbortSignal.timeout(5000) }).catch(() => null);
  await handling;
  await expect(handle.dispose()).rejects.toBe(error);
  expect(await pending).toBeNull();
  for (const { path } of routes) expect((await fetch(url + path)).status).toBe(404);
  app.registerProtocol({ routes, async handle() { return new Response(); } });
  await expect(handle.dispose()).rejects.toBe(error);
  expect((await fetch(url + '/first')).status).toBe(200);
  expect((await fetch(url + '/ping')).status).toBe(200);
});

it.each([false, true])('propagates workload credentials in isolated HTTP contexts (standalone A2A: %s)', async standalone => {
  const app = new AgentArtsRuntimeApp();
  app.entrypoint(async () => AgentArtsRuntimeContext.getWorkloadAccessToken());
  const server = app.run('127.0.0.1', 0);
  cleanup.push(async () => {
    server.closeAllConnections();
    await app.shutdown();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const a2aTokens: Array<string | null> = [];
  const aguiTokens: Array<string | null> = [];
  const execute = async () => {
    await Promise.resolve();
    a2aTokens.push(AgentArtsRuntimeContext.getWorkloadAccessToken());
    return 'ok';
  };
  const a2aUrl = standalone ? (await a2aServer(execute, { runtime: app })).url : url;
  if (!standalone) mountA2aHttp(app, { authenticate, agentCard: testCard(url), execute });
  app.use(createAguiAgent({ authenticate, async execute() {
    await Promise.resolve();
    aguiTokens.push(AgentArtsRuntimeContext.getWorkloadAccessToken());
  } }));
  const tokenHeader = 'X-HW-AgentGateway-Workload-Access-Token';
  const [invocation, a2a, aguiResponse] = await Promise.all([
    post(url + '/invocations', {}, 'alice', { [tokenHeader]: 'invoke-test-token' }).then(json),
    post(a2aUrl + '/a2a', rpc('SendMessage', { message: message() }), 'alice', { [tokenHeader]: 'a2a-test-token' }).then(json),
    post(url + '/ag-ui', input('wat'), 'alice', { [tokenHeader]: 'agui-test-token' }).then(frames),
  ]);
  expect(invocation).toBe('invoke-test-token');
  expect(a2a.result).toBeDefined();
  expect(aguiResponse.at(-1)?.type).toBe(E.RUN_FINISHED);
  expect(a2aTokens).toEqual(['a2a-test-token']);
  expect(aguiTokens).toEqual(['agui-test-token']);

  await json(await post(a2aUrl + '/a2a', rpc('SendMessage', { message: message('no-wat') })));
  await frames(await post(url + '/ag-ui', input('no-wat')));
  expect(a2aTokens.at(-1)).toBeNull();
  expect(aguiTokens.at(-1)).toBeNull();
});

const sessionHeader = 'x-hw-agentarts-session-id';
const sessionOptions = {
  allowedOrigins: ['https://example.org'],
  extraAllowedHeaders: [sessionHeader.toUpperCase(), sessionHeader],
  resolveSessionScope: async ({ headers }: Parameters<ProtocolAuthenticator>[0]) => {
    const value = headers[sessionHeader];
    if (value === 'denied') throw new Error('private session failure');
    return typeof value === 'string' ? value : undefined;
  },
};

it('isolates A2A replay, controls and listing while sharing the principal task quota across restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'a2a-scope-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const execute = vi.fn(() => 'done');
  const start = () => a2aServer(execute, { ...sessionOptions, storage: new FileProtocolStorage(dir), maxTasksPerPrincipal: 3 });
  let server = await start();
  const call = async (session: string, method = 'SendMessage', params: unknown = { message: message() }) =>
    json(await post(server.url + '/a2a', rpc(method, params), 'alice', session ? { [sessionHeader]: session } : {}));
  const id = (await call('a')).result.task.id;
  expect((await call('a')).result.task.id).toBe(id);
  for (const method of ['GetTask', 'CancelTask', 'SubscribeToTask']) {
    expect((await call('b', method, { id })).error.code).toBe(-32001);
  }
  expect((await call('b', 'ListTasks', {})).result.tasks ?? []).toEqual([]);
  await server.close();
  server = await start();
  expect((await call('a')).result.task.id).toBe(id);
  const b = (await call('b')).result.task.id;
  const missing = (await call('')).result.task.id;
  expect(new Set([id, b, missing]).size).toBe(3);
  expect((await call('')).result.task.id).toBe(missing);
  expect((await call('c')).error).toBeDefined();
  expect(execute).toHaveBeenCalledTimes(3);
});

it.each([false, true])('preserves AG-UI parentRunId after restart (replayByRunId=%s)', async replayByRunId => {
  const dir = await mkdtemp(join(tmpdir(), 'agui-parent-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const execute = vi.fn<AguiAgentOptions['execute']>(async () => ({ result: 'done' }));
  const first = await aguiServer(execute, new FileProtocolStorage(dir));
  const parent = await frames(await post(first.url, input('parent')));
  expect(parent.at(-1).type).toBe('RUN_FINISHED');
  const child = input('child', { parentRunId: 'parent' });
  const started = {
    type: 'RUN_STARTED',
    threadId: 'thread',
    runId: 'child',
    parentRunId: 'parent',
  };
  const live = await frames(await post(first.url, child));
  expect(live[0]).toMatchObject(started);
  expect(live.at(-1).type).toBe('RUN_FINISHED');
  await first.close();

  const reopened = await aguiServer(execute, new FileProtocolStorage(dir), { replayByRunId });
  const replay = await frames(await post(reopened.url, replayByRunId ? { threadId: 'thread', runId: 'child' } : child));
  expect(replay[0]).toMatchObject(started);
  expect(replay.at(-1).result).toBe('done');
  if (replayByRunId) {
    const mismatched = await frames(await post(reopened.url, { ...child, parentRunId: 'other' }));
    expect(mismatched[0]).toMatchObject(started);
  }
  expect(execute).toHaveBeenCalledTimes(2);
});

it.each(['RUN_FINISHED', 'RUN_ERROR'])('recovers a legacy parent only from matching AG-UI input (%s)', async terminal => {
  const dir = await mkdtemp(join(tmpdir(), 'agui-legacy-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const storage = new FileProtocolStorage(dir);
  const first = await aguiServer(({ runId }) => {
    if (runId === 'child' && terminal === 'RUN_ERROR') throw new Error('failed');
  }, storage);
  await frames(await post(first.url, input('parent')));
  const child = input('child', { parentRunId: 'parent' });
  const live = await frames(await post(first.url, child));
  expect(live.at(-1).type).toBe(terminal);
  await first.close();

  // Older records kept the input fingerprint but not the parent ID.
  const scope = createHash('sha256').update(JSON.stringify(['agui:/ag-ui', 'tenant', 'alice'])).digest('hex');
  await storage.update<{ runs: { parentRunId?: string }[] }>(scope, 'thread', record => {
    for (const run of record!.runs) delete run.parentRunId;
    return record;
  });

  const execute = vi.fn(() => {});
  const reopened = await aguiServer(execute, new FileProtocolStorage(dir), { replayByRunId: true });
  for (const request of [{ threadId: 'thread', runId: 'child' }, { ...child, parentRunId: 'other' }]) {
    const replay = await frames(await post(reopened.url, request));
    expect(replay[0]).not.toHaveProperty('parentRunId');
  }
  const replay = await frames(await post(reopened.url, child));
  expect(replay[0]).toMatchObject({ type: 'RUN_STARTED', parentRunId: 'parent' });
  expect(replay.at(-1)).toEqual(live.at(-1));
  expect(execute).not.toHaveBeenCalled();
});

it('isolates AG-UI replay and checkpoints across sessions, missing headers and restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agui-scope-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  let runs = 0;
  const execute = vi.fn<AguiAgentOptions['execute']>(async (_, context) => {
    expect(context.checkpoint).toBeUndefined();
    await context.saveCheckpoint({ saved: true });
    return { result: ++runs };
  });
  const start = () => aguiServer(execute, new FileProtocolStorage(dir), sessionOptions);
  let server = await start();
  const run = async (session: string) => (await frames(await post(server.url, input('same'), 'alice', session ? { [sessionHeader]: session } : {}))).at(-1).result;
  expect(await run('a')).toBe(1);
  expect(await run('a')).toBe(1);
  expect(await run('b')).toBe(2);
  await server.close();
  server = await start();
  expect(await run('b')).toBe(2);
  expect(await run('')).toBe(3);
  expect(await run('a')).toBe(1);
  expect(execute).toHaveBeenCalledTimes(3);
});

it('permits configured CORS headers only for approved origins on RPC, REST and AG-UI', async () => {
  const a2a = await a2aServer(() => 'ok', sessionOptions);
  const agui = await aguiServer(() => {}, undefined, sessionOptions);
  for (const url of [a2a.url + '/a2a', a2a.url + '/a2a/rest/message:send', agui.url]) {
    const preflight = (origin: string, header: string) => fetch(url, { method: 'OPTIONS', headers: {
      origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type, ' + header,
    } });
    const allowed = await preflight('https://example.org', sessionHeader);
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-headers')?.split(sessionHeader)).toHaveLength(2);
    expect((await preflight('https://other.org', sessionHeader)).status).toBe(403);
    expect((await preflight('https://example.org', 'x-other')).status).toBe(403);
    const denied = await post(url, {}, 'alice', { [sessionHeader]: 'denied' });
    expect(denied.status).toBe(401);
    expect(await denied.text()).not.toContain('private session failure');
  }
});

it('binds A2A list cursors to the resolved session and shares tasks between REST and RPC', async () => {
  const { url } = await a2aServer(() => 'ok', sessionOptions);
  const call = async (session: string, method: string, params: unknown) =>
    json(await post(url + '/a2a', rpc(method, params), 'alice', { [sessionHeader]: session }));
  const task = (await json(await post(url + '/a2a/rest/message:send', { message: message('rest') }, 'alice', { [sessionHeader]: 'one' }))).task;
  expect((await call('one', 'GetTask', { id: task.id })).result.id).toBe(task.id);
  expect((await call('two', 'GetTask', { id: task.id })).error.code).toBe(-32001);
  await call('one', 'SendMessage', { message: message('rpc') });
  const page = (await call('one', 'ListTasks', { pageSize: 1 })).result;
  expect(page.nextPageToken).toBeTruthy();
  expect((await call('two', 'ListTasks', { pageToken: page.nextPageToken })).error).toBeDefined();
  expect((await call('one', 'ListTasks', { pageToken: page.nextPageToken })).result.tasks).toHaveLength(1);
});

it('rejects malformed extra CORS names and wildcard at registration', () => {
  for (const name of ['*', '', 'x-a,x-b', 'x-a\r\nx-b', 'bad name']) {
    expect(() => createAguiAgent({ authenticate, execute: () => {}, extraAllowedHeaders: [name] })).toThrow();
  }
});

it('retains default preflight denial and isolates enabled no-session reads from legacy keys', async () => {
  const storage = new MemoryProtocolStorage();
  const legacy = await a2aServer(() => 'old', { storage, allowedOrigins: sessionOptions.allowedOrigins });
  const body = rpc('SendMessage', { message: message() });
  const id = (await json(await post(legacy.url + '/a2a', body))).result.task.id;
  expect((await json(await post(legacy.url + '/a2a', body, 'alice', { [sessionHeader]: 'ignored' }))).result.task.id).toBe(id);
  const preflight = await fetch(legacy.url + '/a2a', { method: 'OPTIONS', headers: {
    origin: 'https://example.org', 'access-control-request-method': 'POST', 'access-control-request-headers': sessionHeader,
  } });
  expect(preflight.status).toBe(403);
  await legacy.close();
  const scoped = await a2aServer(() => 'new', { storage, ...sessionOptions });
  expect((await json(await post(scoped.url + '/a2a', body))).result.task.id).not.toBe(id);
});

it('serializes concurrent session admission against one principal quota', async () => {
  const { url } = await a2aServer(() => 'ok', { ...sessionOptions, maxTasksPerPrincipal: 1 });
  const replies = await Promise.all(['a', 'b'].map(async session =>
    json(await post(url + '/a2a', rpc('SendMessage', { message: message() }), 'alice', { [sessionHeader]: session }))));
  expect(replies.filter(reply => reply.result?.task)).toHaveLength(1);
  expect(replies.filter(reply => reply.error)).toHaveLength(1);
});

it('does not resolve unauthenticated sessions or fall back when resolution fails', async () => {
  const resolveSessionScope = vi.fn(() => '');
  const execute = vi.fn(() => {});
  const { url } = await aguiServer(execute, undefined, { resolveSessionScope });
  expect((await post(url, input('same'), 'bad')).status).toBe(401);
  expect(resolveSessionScope).not.toHaveBeenCalled();
  expect((await post(url, input('same'))).status).toBe(401);
  expect(resolveSessionScope).toHaveBeenCalledWith(expect.anything(), { tenantId: 'tenant', subject: 'alice' });
  expect(execute).not.toHaveBeenCalled();
});

it('isolates live A2A tasks with identical message IDs, subscriptions and cancellation', async () => {
  const signals = new Map<string, AbortSignal>();
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const { url } = await a2aServer(async (_, context) => {
    signals.set(context.task.id, context.signal);
    await new Promise<void>(resolve => {
      context.signal.addEventListener('abort', () => resolve(), { once: true });
      void barrier.then(resolve);
    });
    return 'done';
  }, { ...sessionOptions, runtime: new AgentArtsRuntimeApp({ maxConcurrency: 2 }) });
  const call = (session: string, method: string, params: unknown) =>
    post(url + '/a2a', rpc(method, params), 'alice', { [sessionHeader]: session });
  const send = async (session: string) => (await json(await call(session, 'SendMessage', {
    message: message('shared'), configuration: { returnImmediately: true },
  }))).result.task.id as string;
  try {
    const [a, b] = await Promise.all([send('a'), send('b')]);
    expect(a).not.toBe(b);
    expect(await send('a')).toBe(a);
    expect(signals.size).toBe(2);
    for (const method of ['GetTask', 'SubscribeToTask', 'CancelTask']) {
      expect((await json(await call('b', method, { id: a }))).error.code).toBe(-32001);
    }
    expect(signals.get(a)?.aborted).toBe(false);
    const subscription = await call('a', 'SubscribeToTask', { id: a });
    expect(subscription.headers.get('content-type')).toContain('text/event-stream');
    expect((await json(await call('a', 'CancelTask', { id: a }))).result.status.state).toBe('TASK_STATE_CANCELED');
    expect(await subscription.text()).toContain(a);
    expect(signals.get(a)?.aborted).toBe(true);
    expect(signals.get(b)?.aborted).toBe(false);
    expect((await json(await call('b', 'GetTask', { id: b }))).result.status.state).toBe('TASK_STATE_WORKING');
  } finally { release(); }
});

it('isolates AG-UI simultaneous runs with identical thread/run IDs and rejects same-session overlap', async () => {
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const execute = vi.fn(async () => { await barrier; });
  const { url } = await aguiServer(execute, undefined, sessionOptions);
  const send = (session: string) => post(url, input('same'), 'alice', { [sessionHeader]: session });
  const streams = [send('a'), send('b')];
  try {
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    expect((await send('a')).status).toBe(409);
  } finally { release(); }
  for (const stream of streams) expect((await frames(await stream)).at(-1).type).toBe('RUN_FINISHED');
});

it('keeps pending AG-UI interrupts and resume payloads private after restarting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agui-interrupt-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const first = await aguiServer((_, context) => context.interrupt(
    [{ id: 'approve', reason: 'approval', message: 'Continue?' }], { owner: 'a' },
  ), new FileProtocolStorage(dir), sessionOptions);
  const a = { [sessionHeader]: 'a' };
  expect((await frames(await post(first.url, input('pause'), 'alice', a))).at(-1).outcome.type).toBe('interrupt');
  await first.close();
  const { url } = await aguiServer((_, context) => ({
    result: { checkpoint: context.checkpoint ?? null, resume: context.resume },
  }), new FileProtocolStorage(dir), sessionOptions);
  const resume = [{ interruptId: 'approve', status: 'resolved', payload: true }];
  const run = async (headers: Record<string, string>) =>
    (await frames(await post(url, input('continue', { resume }), 'alice', headers))).at(-1).result;
  expect(await run({ [sessionHeader]: 'b' })).toEqual({ checkpoint: null, resume: [] });
  expect(await run({})).toEqual({ checkpoint: null, resume: [] });
  expect((await post(url, input('missing-answer'), 'alice', a)).status).toBe(400);
  expect(await run(a)).toEqual({ checkpoint: { owner: 'a' }, resume });
});
