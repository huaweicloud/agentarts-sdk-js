/**
 * Provider-mode identity, end to end: the real plugin entry (`apply`) on a
 * real Cordis context, the real AgentArts data-plane client over a local HTTP
 * fake, and a mock `memoryIdentity` provider whose bindings the tests flip.
 *
 * What must hold everywhere: one Space and one HTTP client serve many actors;
 * every session's rows carry the fixed identity its writer resolved at
 * create/open; operations that cannot confirm an identity are refused instead
 * of falling back to a shared actor.
 */

import { afterEach, beforeEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Context } from '@deepseek-ai/cordis';
import { SESSION_FORMAT_VERSION, SessionLogOffset } from '@deepseek-ai/dsh-session';

import {
  apply,
  Config,
  inject,
  name,
  type DshConfig,
} from '../../../../packages/dsh-agentarts-memory/src/index.js';
import {
  SessionIdentityError,
  type MemoryIdentity,
} from '../../../../packages/dsh-agentarts-memory/src/shared/identity.js';
import type { ToolDefinition } from '../../../../packages/dsh-agentarts-memory/src/types.js';

const BASE = '/v1/core/spaces/space-1';
const KEY = 'stub-key';

// `apply` resolves configuration with environment variables taking precedence
// over the config row. A deployment environment that exports the space,
// endpoint, user or API key would silently redirect these tests away from the
// local fake data plane, so neutralize every variable the plugin reads before
// each test and restore the originals afterwards (same pattern as
// integration.test.ts).
const ENV_KEYS = [
  'AGENTARTS_MEMORY_SPACE_ID',
  'AGENTARTS_MEMORY_DATA_ENDPOINT',
  'AGENTARTS_MEMORY_USER_ID',
  'AGENTARTS_MEMORY_RERANK',
  'DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED',
  'DSH_AGENTARTS_MEMORY_EXTRACT_TYPES',
  'HUAWEICLOUD_SDK_MEMORY_API_KEY',
  'HUAWEICLOUD_SDK_REGION',
  'HUAWEICLOUD_REGION',
  'OS_REGION_NAME',
];

beforeEach(() => {
  for (const key of ENV_KEYS) vi.stubEnv(key, undefined);
});
afterEach(() => vi.unstubAllEnvs());

type SessionFixture = { head: Record<string, unknown>; rows: Array<Record<string, unknown>> };

/** A stateful AgentArts data-plane fake: sessions, messages and search. */
function dataPlane(compact = false) {
  const sessions = new Map<string, SessionFixture>();
  const searches: Array<Record<string, unknown>> = [];
  const requests: Array<{ method?: string; url?: string; body: any }> = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
    });
    request.on('end', () => {
      const url = new URL(request.url!, 'http://127.0.0.1');
      const body = raw === '' ? undefined : JSON.parse(raw);
      requests.push({ method: request.method, url: request.url, body });
      const send = (status: number, payload?: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(status === 204 ? undefined : JSON.stringify(payload));
      };
      const fail = (status: number, code: string, message: string) =>
        send(status, { error_code: code, error_msg: message });
      if (request.method === 'POST' && url.pathname === `${BASE}/sessions`) {
        if (sessions.has(String(body.id))) return fail(409, 'AgentArts.01020101', 'exists');
        sessions.set(String(body.id), { head: { ...body }, rows: [] });
        return send(200, compact ? { id: body.id } : body);
      }
      if (request.method === 'GET' && url.pathname === `${BASE}/sessions`) {
        const offset = Number(url.searchParams.get('offset') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '100');
        const items = [...sessions.keys()]
          .slice(offset, offset + limit)
          .map((id) => {
            const head = sessions.get(id)!.head;
            return compact ? { id, meta: head.meta } : head;
          });
        return send(200, { items, total: sessions.size, offset });
      }
      const session = url.pathname.match(/^\/v1\/core\/spaces\/space-1\/sessions\/([^/]+)$/);
      if (request.method === 'GET' && session) {
        const found = sessions.get(decodeURIComponent(session[1]!));
        return found ? send(200, found.head) : fail(404, 'AgentArts.01020005', 'not found');
      }
      const messages = url.pathname.match(
        /^\/v1\/core\/spaces\/space-1\/sessions\/([^/]+)\/messages$/,
      );
      if (messages) {
        const found = sessions.get(decodeURIComponent(messages[1]!));
        if (!found) return fail(404, 'AgentArts.01020005', 'not found');
        if (request.method === 'GET') {
          const offset = Number(url.searchParams.get('offset') ?? '0');
          const limit = Number(url.searchParams.get('limit') ?? '100');
          return send(200, {
            total: found.rows.length,
            offset,
            items: found.rows.slice(offset, offset + limit),
          });
        }
        if (body.prev_seq !== found.rows.length)
          return fail(409, 'AgentArts.01020102', 'position conflict');
        const appended = body.messages.map((message: unknown, at: number) => ({
          ...(message as object),
          seq: body.prev_seq + at + 1,
        }));
        found.rows.push(...appended);
        return send(200, { count: appended.length, messages: appended });
      }
      if (request.method === 'POST' && url.pathname === `${BASE}/memories/search`) {
        searches.push(body);
        return send(200, {
          records: [
            {
              record: {
                id: 'mem-1',
                strategy_type: 'semantic',
                content: `fact for ${body.actor_id}`,
              },
              score: 0.91,
            },
          ],
        });
      }
      return fail(404, 'AgentArts.01020005', `no route ${url.pathname}`);
    });
  });
  let port = 0;
  const ready = new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      port = (server.address() as { port: number }).port;
      resolve();
    }),
  );
  return {
    get url() {
      return `http://127.0.0.1:${port}`;
    },
    ready,
    sessions,
    searches,
    requests,
    close: () => {
      ready.then(() => new Promise<void>((resolve) => server.close(() => resolve())));
    },
  };
}

/** Bindings the tests flip mid-flight; an Error entry makes resolve throw. */
function mockProvider() {
  const bindings = new Map<string, MemoryIdentity | Error>();
  const calls: string[] = [];
  return {
    bindings,
    calls,
    service: {
      async resolve(sessionId: string): Promise<MemoryIdentity | undefined> {
        calls.push(sessionId);
        const bound = bindings.get(sessionId);
        if (bound instanceof Error) throw bound;
        return bound;
      },
    },
  };
}

/** Mount the whole plugin (real apply) on a real Cordis context. */
async function mount(
  t: { onTestFinished(fn: () => unknown): void },
  plane: { url: string; close(): void },
  provider?: unknown,
  extraConfig: Record<string, unknown> = {},
) {
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  t.onTestFinished(() => plane.close());
  if (provider !== undefined) ctx.provide('memoryIdentity', provider);
  const tools: ToolDefinition[] = [];
  ctx.provide('tools', {
    register: (definition: ToolDefinition) => {
      tools.push(definition);
      return () => {};
    },
  });
  await ctx.plugin({ name, inject, apply, Config } as unknown as Parameters<Context['plugin']>[0], {
    spaceId: 'space-1',
    apiKey: KEY,
    endpoint: plane.url,
    assistantId: 'cfg-bot',
    ...extraConfig,
  });
  return {
    ctx,
    tools,
    persistence: (ctx as unknown as { sessionPersistence: any }).sessionPersistence,
    emit: (event: string, ...args: unknown[]) =>
      (ctx as unknown as { emit(name: string, ...rest: unknown[]): void }).emit(event, ...args),
    waterfall: (event: string, ...args: unknown[]) =>
      (ctx as unknown as { waterfall(name: string, ...rest: unknown[]): Promise<any> }).waterfall(
        event,
        ...args,
      ),
  };
}

const header = (id: string) => ({
  id,
  version: SESSION_FORMAT_VERSION,
  createdAt: 1000,
  isSeeded: false,
});

// A full DSH session event (the envelope the `session/event` listener takes).
const liveUser = (seq: number, text: string) => ({
  type: 'user/message',
  seq,
  time: 1000 + seq,
  surfaceOp: 'append',
  data: {
    id: 'm' + seq,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  },
});

const providerConfig = (extra: Record<string, unknown> = {}) => ({
  identity: { mode: 'provider' },
  ...extra,
});

const identityError = (code: string) => (error: unknown) =>
  error instanceof SessionIdentityError && error.code === code;

test('provider mode without the memoryIdentity service fails initialization', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  t.onTestFinished(plane.close);
  const tools: ToolDefinition[] = [];
  ctx.provide('tools', {
    register: (definition: ToolDefinition) => {
      tools.push(definition);
      return () => {};
    },
  });
  await assert.rejects(
    Promise.resolve(
      ctx.plugin({ name, inject, apply, Config } as unknown as Parameters<Context['plugin']>[0], {
        spaceId: 'space-1',
        apiKey: KEY,
        endpoint: plane.url,
        identity: { mode: 'provider' },
      }),
    ),
    /memoryIdentity/,
  );
  assert.equal(tools.length, 0, 'a failed init registers nothing');
});

test('a memoryIdentity service without resolve fails initialization', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  t.onTestFinished(plane.close);
  ctx.provide('tools', { register: () => () => {} });
  ctx.provide('memoryIdentity', {});
  await assert.rejects(
    Promise.resolve(
      ctx.plugin({ name, inject, apply, Config } as unknown as Parameters<Context['plugin']>[0], {
        spaceId: 'space-1',
        apiKey: KEY,
        endpoint: plane.url,
        identity: { mode: 'provider' },
      }),
    ),
    /memoryIdentity/,
  );
});

test('concurrent sessions keep their own fixed identities end to end', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const mock = mockProvider();
  mock.bindings.set('session-a', { actorId: 'user-a', assistantId: 'asst-a' });
  mock.bindings.set('session-b', { actorId: 'user-b' });
  const { persistence, emit } = await mount(t, plane, mock.service, providerConfig());

  const a = await persistence.create(header('session-a'));
  const b = await persistence.create(header('session-b'));
  // Interleave the two users' live events, then flush both writers.
  emit('session/event', { id: 'session-a' }, liveUser(0, 'hello from a'));
  emit('session/event', { id: 'session-b' }, liveUser(0, 'hello from b'));
  emit('session/event', { id: 'session-a' }, liveUser(1, 'more from a'));
  emit('session/event', { id: 'session-b' }, liveUser(1, 'more from b'));
  await Promise.all([a.flush(), b.flush()]);
  await a.close();
  await b.close();

  const rowsOf = (id: string) => plane.sessions.get(id)!.rows;
  assert.deepEqual(
    rowsOf('session-a').map((row) => [row.actor_id, row.assistant_id]),
    [
      ['user-a', 'asst-a'],
      ['user-a', 'asst-a'],
    ],
  );
  // user-b's binding omits the assistant: the configured one applies.
  assert.deepEqual(
    rowsOf('session-b').map((row) => [row.actor_id, row.assistant_id]),
    [
      ['user-b', 'cfg-bot'],
      ['user-b', 'cfg-bot'],
    ],
  );
  assert.equal(plane.sessions.get('session-a')!.head.actor_id, 'user-a');
  assert.equal(plane.sessions.get('session-b')!.head.actor_id, 'user-b');
  // Both sessions read back their full interleaved-but-independent history.
  const readerB = await persistence.open('session-b' as never, 'read');
  assert.equal((await readerB.read()).events.length, 2);
  await readerB.close();
});

test('a matching binding resumes a session and keeps one row identity', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const mock = mockProvider();
  mock.bindings.set('session-r', { actorId: 'user-r' });
  const { persistence, emit } = await mount(t, plane, mock.service, providerConfig());

  const first = await persistence.create(header('session-r'));
  emit('session/event', { id: 'session-r' }, liveUser(0, 'first'));
  await first.flush();
  await first.close();

  // Same binding: the resume is verified against storage and continues it.
  mock.bindings.set('session-r', { actorId: 'user-r' });
  const second = await persistence.open('session-r' as never, 'write');
  emit('session/event', { id: 'session-r' }, liveUser(1, 'second'));
  await second.flush();
  await second.close();

  const rows = plane.sessions.get('session-r')!.rows;
  assert.deepEqual(
    rows.map((row) => row.actor_id),
    ['user-r', 'user-r'],
  );
  assert.deepEqual(
    rows.map((row) => row.id),
    ['hmsg-0', 'hmsg-1'],
    'the resume continues the log at the stored tail',
  );
});

test('a conflicting binding refuses to resume, read or stat the session', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const mock = mockProvider();
  mock.bindings.set('session-d', { actorId: 'user-d' });
  mock.bindings.set('session-e', { actorId: 'user-e' });
  const { persistence, emit } = await mount(t, plane, mock.service, providerConfig());

  const writer = await persistence.create(header('session-d'));
  emit('session/event', { id: 'session-d' }, liveUser(0, 'secret of d'));
  await writer.flush();
  await writer.close();
  const foreign = await persistence.create(header('session-e'));
  await foreign.close();

  // The binding moved to another user while storage still says user-d.
  mock.bindings.set('session-d', { actorId: 'user-e' });
  await assert.rejects(
    persistence.open('session-d' as never, 'write'),
    identityError('SESSION_IDENTITY_CONFLICT'),
  );
  await assert.rejects(
    persistence.open('session-d' as never, 'read'),
    identityError('SESSION_IDENTITY_CONFLICT'),
  );
  assert.equal(await persistence.stat('session-d' as never), undefined);
  const listed = await persistence.list();
  assert.deepEqual(
    listed.map((snapshot: { header: { id: string } }) => snapshot.header.id),
    ['session-e'],
    'list shows only sessions the caller owns',
  );
});

test('binding changes affect new writers and leave active writer extraction policy intact', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const mock = mockProvider();
  mock.bindings.set('session-c', { actorId: 'user-c' });
  const { persistence, emit } = await mount(
    t,
    plane,
    mock.service,
    providerConfig({ extract: { enabled: true } }),
  );

  const handle = await persistence.create(header('session-c'));
  mock.calls.length = 0;
  emit('session/event', { id: 'session-c' }, liveUser(0, 'bound'));
  mock.bindings.delete('session-c');
  emit('session/event', { id: 'session-c' }, liveUser(1, 'unbound'));
  mock.bindings.set('session-c', new Error('identity backend down'));
  emit('session/event', { id: 'session-c' }, liveUser(2, 'provider unavailable'));
  mock.bindings.set('session-c', { actorId: 'other' });
  emit('session/event', { id: 'session-c' }, liveUser(3, 'rebound'));
  await handle.close();
  assert.deepEqual(mock.calls, []);
  const rows = plane.sessions.get('session-c')!.rows;
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(row.actor_id, 'user-c');
    assert.equal(row.assistant_id, 'cfg-bot');
    assert.equal(row.skip_extract, false);
  }

  // New writers for unbound or failing ids are refused outright.
  mock.bindings.delete('session-c');
  await assert.rejects(
    persistence.create(header('session-new')),
    identityError('SESSION_IDENTITY_UNBOUND'),
  );
  await assert.rejects(
    persistence.open('session-c' as never, 'write'),
    identityError('SESSION_IDENTITY_UNBOUND'),
  );
  mock.bindings.set('session-new', new Error('identity backend down'));
  await assert.rejects(
    persistence.create(header('session-new')),
    identityError('SESSION_IDENTITY_UNBOUND'),
  );
  // A session without a stored actor cannot be confirmed either.
  plane.sessions.set('session-old', {
    head: {
      id: 'session-old',
      meta: {
        harness: {
          format: 'dsh/v1',
          storage: 'messages/v1',
          header: header('session-old'),
          initial_event_count: 0,
        },
      },
    },
    rows: [],
  });
  mock.bindings.set('session-old', { actorId: 'user-c' });
  await assert.rejects(
    persistence.open('session-old' as never, 'read'),
    identityError('SESSION_IDENTITY_UNATTRIBUTED'),
  );
});

test('derived sessions inherit a verified parent identity and refuse cross-actor forks', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const mock = mockProvider();
  mock.bindings.set('session-p', { actorId: 'user-p' });
  const { persistence, emit } = await mount(t, plane, mock.service, providerConfig());

  const parent = await persistence.create(header('session-p'));
  emit('session/event', { id: 'session-p' }, liveUser(0, 'parent fact'));
  await parent.flush();
  const parentEvents = (await parent.read()).events;

  // An SDK-generated fork target nobody bound inherits the parent's identity.
  const fork = await persistence.forkSession('session-p' as never, 'session-fork');
  await fork.close();
  const forkRows = plane.sessions.get('session-fork')!.rows;
  assert.equal(forkRows.length, 1);
  assert.equal(forkRows[0]!.actor_id, 'user-p');
  assert.equal(plane.sessions.get('session-fork')!.head.actor_id, 'user-p');

  // Once the host binds the fork, it opens and reads under that identity.
  mock.bindings.set('session-fork', { actorId: 'user-p' });
  const forkReader = await persistence.open('session-fork' as never, 'read');
  assert.equal((await forkReader.read()).events.length, 1);
  await forkReader.close();

  // A fork target bound to another actor refuses to copy the parent's log.
  mock.bindings.set('session-cross', { actorId: 'user-q' });
  await assert.rejects(
    persistence.forkSession('session-p' as never, 'session-cross'),
    identityError('SESSION_IDENTITY_CONFLICT'),
  );

  // DSH-side derived creates follow the same rule through parentSource.
  const child = await persistence.create(header('session-child'), {
    parentSource: {
      sessionId: 'session-p' as never,
      endSeq: SessionLogOffset(1),
      events: parentEvents,
    },
  });
  await child.close();
  assert.equal(plane.sessions.get('session-child')!.head.actor_id, 'user-p');

  mock.bindings.set('session-child-q', { actorId: 'user-q' });
  await assert.rejects(
    persistence.create(header('session-child-q'), {
      parentSource: {
        sessionId: 'session-p' as never,
        endSeq: SessionLogOffset(1),
        events: parentEvents,
      },
    }),
    identityError('SESSION_IDENTITY_CONFLICT'),
  );
  // An unbound child with a bound parent inherits the parent's identity.
  const childOrphan = await persistence.create(header('session-child-orphan'), {
    parentSource: {
      sessionId: 'session-p' as never,
      endSeq: SessionLogOffset(1),
      events: parentEvents,
    },
  });
  await childOrphan.close();
  assert.equal(plane.sessions.get('session-child-orphan')!.head.actor_id, 'user-p');
});

test('tools and recall run under the session identity and refuse without one', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const mock = mockProvider();
  mock.bindings.set('session-t', { actorId: 'user-t' });
  const { persistence, tools, waterfall } = await mount(
    t,
    plane,
    mock.service,
    providerConfig({
      memory: { recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0 } },
    }),
  );

  const writer = await persistence.create(header('session-t'));
  const search = tools.find((tool) => tool.name === 'huawei_memory_search')!;
  const agent = { session: { id: 'session-t' } };

  assert.deepEqual(mock.calls, ['session-t']);
  mock.bindings.set('session-t', new Error('provider offline'));
  await search.execute({ query: 'preferences' }, { agent });
  assert.equal(plane.searches.at(-1)!.actor_id, 'user-t');

  // Recall injects the hit the search returned for that actor.
  const enter = {
    kind: 'enter',
    messages: [{ content: [{ type: 'text', text: 'what do you know about me' }] }],
  } as const;
  const decision = await waterfall('agent/pre-step', { step: 1, agent }, async () => enter);
  assert.equal(decision.messages.length, 2);
  assert.match(decision.messages[0].content[0].text, /fact for user-t/);
  assert.equal(plane.searches.at(-1)!.actor_id, 'user-t');

  mock.bindings.set('session-t', { actorId: 'other', assistantId: 'other-bot' });
  await search.execute({ query: 'preferences' }, { agent });
  assert.equal(plane.searches.at(-1)!.actor_id, 'user-t');
  assert.equal(plane.searches.at(-1)!.assistant_id, 'cfg-bot');
  const cached = await waterfall('agent/pre-step', { step: 1, agent }, async () => enter);
  assert.match(cached.messages[0].content[0].text, /fact for user-t/);
  assert.deepEqual(mock.calls, ['session-t']);

  // A session without a confirmable identity is refused, not defaulted.
  mock.bindings.delete('session-t');
  await writer.close();
  await assert.rejects(search.execute({ query: 'preferences' }, { agent }), {
    name: 'MemoryError',
    code: 'conflict',
  });
  await assert.rejects(search.execute({ query: 'preferences' }, undefined), {
    name: 'MemoryError',
    code: 'conflict',
  });
  const unchanged = await waterfall('agent/pre-step', { step: 1, agent }, async () => enter);
  assert.deepEqual(unchanged.messages, enter.messages);
  const searchesBefore = plane.searches.length;
  await waterfall('agent/pre-step', { step: 1, agent: {} }, async () => enter);
  assert.equal(plane.searches.length, searchesBefore, 'a sessionless agent recalls nothing');

  // Two users asking the same query never share a cache entry.
  mock.bindings.set('session-x', { actorId: 'user-x' });
  const agentX = { session: { id: 'session-x' } };
  await waterfall('agent/pre-step', { step: 1, agent: agentX }, async () => enter);
  assert.deepEqual(
    plane.searches.slice(-2).map((body) => body.actor_id),
    ['user-t', 'user-x'],
    'the same query searches once per actor',
  );
  assert.match(
    (await waterfall('agent/pre-step', { step: 1, agent: agentX }, async () => enter)).messages[0]
      .content[0].text,
    /fact for user-x/,
  );
});

test('static mode ignores a provided memoryIdentity service', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const mock = mockProvider();
  mock.bindings.set('session-s', { actorId: 'provider-actor' });
  const { persistence, tools } = await mount(t, plane, mock.service, { actorId: 'row-actor' });

  const writer = await persistence.create(header('session-s'));
  await writer.close();
  assert.equal(plane.sessions.get('session-s')!.head.actor_id, 'row-actor');

  const search = tools.find((tool) => tool.name === 'huawei_memory_search')!;
  const value = (await search.execute({ query: 'q' }, undefined)) as { results: unknown[] };
  assert.equal(value.results.length, 1);
  assert.equal(plane.searches[0]!.actor_id, 'row-actor');
});

test('static sessions require a matching owner before any message read or fork', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const { persistence } = await mount(t, plane, undefined, { actorId: 'current' });
  const writer = await persistence.create(header('s'));
  await writer.close();
  const { head } = plane.sessions.get('s')!;
  plane.requests.length = 0;
  for (const [actor, assistant] of [
    ['other', 'cfg-bot'], ['current', 'other'], [undefined, undefined],
  ]) {
    head.actor_id = actor;
    head.assistant_id = assistant;
    assert.deepEqual(await persistence.list(), []);
    assert.equal(await persistence.stat('s'), undefined);
    for (const mode of ['read', 'write']) {
      await assert.rejects(persistence.open('s', mode), SessionIdentityError);
    }
    await assert.rejects(persistence.forkSession('s', 'child'), SessionIdentityError);
  }
  assert.equal(plane.requests.some(({ url }) => url?.includes('/messages')), false);
  assert.equal(plane.sessions.has('child'), false);
});

test('compact create and list responses require an owned detail before probing messages', async (t) => {
  const plane = dataPlane(true);
  await plane.ready;
  const { persistence } = await mount(t, plane, undefined, { actorId: 'current' });
  const writer = await persistence.create(header('s'));
  await writer.close();
  const { head } = plane.sessions.get('s')!;
  assert.equal((await persistence.list()).length, 1);
  head.actor_id = 'other';
  plane.requests.length = 0;
  assert.deepEqual(await persistence.list(), []);
  assert.deepEqual(plane.requests.map(({ url }) => url?.split('?')[0]),
    [BASE + '/sessions', BASE + '/sessions/s']);
});

test('verified static sessions can replay unattributed legacy rows but reject conflicting rows', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const { persistence, emit } = await mount(t, plane, undefined, { actorId: 'current' });
  const writer = await persistence.create(header('s'));
  emit('session/event', { id: 's' }, liveUser(0, 'original'));
  await writer.close();
  const row = plane.sessions.get('s')!.rows[0]!;
  delete row.actor_id;
  delete row.assistant_id;
  const reader = await persistence.open('s', 'read');
  await reader.read();
  row.actorId = 'other';
  row.assistantId = 'cfg-bot';
  await assert.rejects(reader.read(), identityError('SESSION_IDENTITY_CONFLICT'));
  await reader.close();
});

test('when tools start disabled, unknown and marked results still skip extraction', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const { persistence, emit, tools } = await mount(t, plane, undefined, {
    memory: { enabled: false },
    extract: { enabled: true, types: ['tool/call', 'tool/result'] },
  });
  assert.equal(tools.length, 0);
  const writer = await persistence.create(header('s'));
  const result = (seq: number, callId: string, meta?: object) => ({
    type: 'tool/result', seq, time: 1000 + seq, surfaceOp: 'append',
    data: {
      turn: 1, step: 1, ...(meta && { meta }),
      message: {
        id: 'r' + seq, role: 'tool', source: { kind: 'tool', callId },
        content: [{ type: 'text', text: 'sample' }], toolCallId: callId,
      },
    },
  });
  emit('session/event', { id: 's' }, result(0, 'orphan'));
  emit('session/event', { id: 's' }, result(1, 'marked', { agentartsMemory: {} }));
  emit('session/event', { id: 's' }, {
    type: 'tool/call', seq: 2, time: 1002,
    data: { name: 'read_file', arguments: '{}', callId: 'ordinary', turn: 1, step: 1 },
  });
  emit('session/event', { id: 's' }, result(3, 'ordinary'));
  await writer.close();
  assert.deepEqual(plane.sessions.get('s')!.rows.map((row) => row.skip_extract),
    [true, true, false, false]);
});

test('readers and writers share an owner until the last handle closes', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const mock = mockProvider();
  const { persistence } = await mount(t, plane, mock.service, providerConfig());
  mock.bindings.set('s', { actorId: 'a' });
  const writer = await persistence.create(header('s'));
  mock.bindings.delete('s');
  const first = await persistence.open('s', 'read');
  const second = await persistence.open('s', 'read');
  await writer.close();
  await first.close();
  await first.close();
  await second.read();
  await persistence.stat('s');
  const resumed = await persistence.open('s', 'write');
  await second.close();
  await resumed.read();
  await resumed.close();
  assert.deepEqual(mock.calls, ['s']);

  plane.requests.length = 0;
  for (const binding of [{ actorId: 'b' }, { actorId: 'a', assistantId: 'other' }]) {
    mock.bindings.set('s', binding);
    await assert.rejects(persistence.open('s', 'read'), identityError('SESSION_IDENTITY_CONFLICT'));
    await assert.rejects(
      persistence.open('s', 'write'),
      identityError('SESSION_IDENTITY_CONFLICT'),
    );
    assert.equal(await persistence.stat('s'), undefined);
  }
  assert.equal(
    plane.requests.some((request) => request.url?.includes('/messages')),
    false,
  );
});

test('failed or malformed child bindings never use the parent as fallback', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const mock = mockProvider();
  const { persistence } = await mount(t, plane, mock.service, providerConfig());
  mock.bindings.set('parent', { actorId: 'a' });
  const parent = await persistence.create(header('parent'));
  for (const binding of [
    new Error('unavailable'),
    { actorId: ' ' },
    { actorId: 'a', assistantId: 42 as never },
  ]) {
    mock.bindings.set('child', binding);
    await assert.rejects(
      persistence.forkSession('parent', 'child'),
      identityError('SESSION_IDENTITY_UNBOUND'),
    );
    assert.equal(plane.sessions.has('child'), false);
  }
  await parent.close();
});

test('a subagent keeps its inherited owner after the parent closes', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const mock = mockProvider();
  mock.bindings.set('parent', { actorId: 'p' });
  const { persistence, tools } = await mount(t, plane, mock.service, providerConfig());
  const parent = await persistence.create(header('parent'));
  const child = await persistence.create({
    ...header('child'),
    origin: 'subagent',
    parentSession: 'parent',
  });
  assert.equal(plane.sessions.get('child')!.head.actor_id, 'p');
  const exec = { agent: { session: { id: 'child' } } };
  await tools[0]!.execute({ query: 'q' }, exec);
  assert.equal(plane.searches[0]!.actor_id, 'p');
  await parent.close();
  mock.bindings.delete('parent');
  await tools[0]!.execute({ query: 'q' }, exec);
  assert.equal(plane.searches[1]!.actor_id, 'p');
  assert.deepEqual(mock.calls, ['parent', 'child']);
  await child.close();
  await assert.rejects(persistence.open('child', 'read'), identityError('SESSION_IDENTITY_UNBOUND'));
});

test('a mismatched message identity in history is rejected before replay', async (t) => {
  const plane = dataPlane();
  await plane.ready;
  const mock = mockProvider();
  mock.bindings.set('s', { actorId: 'a' });
  const { persistence, emit } = await mount(t, plane, mock.service, providerConfig());
  const writer = await persistence.create(header('s'));
  emit('session/event', { id: 's' }, liveUser(0, 'text'));
  await writer.close();
  plane.sessions.get('s')!.rows[0]!.actor_id = 'b';
  const reader = await persistence.open('s', 'read');
  await assert.rejects(reader.read(), identityError('SESSION_IDENTITY_CONFLICT'));
  await reader.close();
});
