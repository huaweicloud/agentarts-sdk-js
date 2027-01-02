/**
 * The `huawei_session_history` tool, end to end: the real plugin entry
 * (`apply`) on a real Cordis context, the real AgentArts data-plane client
 * and a real `DshSessionPersistence` over a local HTTP fake of the data
 * plane. Sessions are written through the persistence service itself, so the
 * reads exercise the actual journal + codec path.
 *
 * Covered: a successful same-workspace query, a direct session_id read
 * (no POST search), identity and workspace mismatches, malformed or
 * unprovable sources, service failures, per-window bounds and pagination —
 * plus the invariant that neither entry point ever issues a `GET /sessions`
 * directory listing.
 */

import { beforeEach, afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Context } from '@deepseek-ai/cordis';
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session';

import {
  apply,
  Config,
  inject,
  name,
  type DshConfig,
} from '../../../../packages/dsh-agentarts-memory/src/index.js';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';
import type { ToolDefinition } from '../../../../packages/dsh-agentarts-memory/src/types.js';

const BASE = '/v1/core/spaces/space-1';
const KEY = 'stub-key';
const CWD = '/fixture/workspace';
const CALLER = 'caller-session';
const ACTOR = 'configured-actor';

const ENV_KEYS = [
  'AGENTARTS_MEMORY_SPACE_ID',
  'AGENTARTS_MEMORY_DATA_ENDPOINT',
  'AGENTARTS_MEMORY_USER_ID',
  'AGENTARTS_MEMORY_RERANK',
  'DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED',
  'DSH_AGENTARTS_MEMORY_EXTRACT_TYPES',
  'HUAWEICLOUD_SDK_MEMORY_API_KEY',
];

beforeEach(() => {
  for (const key of ENV_KEYS) vi.stubEnv(key, undefined);
});
afterEach(() => vi.unstubAllEnvs());

type FixtureHead = Record<string, unknown> & {
  meta: { harness: Record<string, unknown> & { header: Record<string, unknown> } };
};
type FixtureRow = Record<string, unknown> & {
  seq: number;
  id: string;
  parts: Array<Record<string, unknown>>;
};
type SessionFixture = {
  head: FixtureHead;
  rows: FixtureRow[];
};

interface PlaneOptions {
  /** Hits returned by POST /memories/search. */
  searchRecords?: unknown[];
  searchEnvelope?: 'records' | 'results';
  /** Per-request status override; a Map key of '*' applies to every route. */
  status?: Record<string, number>;
  space?: string;
  beforeRequest?: (path: string) => void;
}

/**
 * A stateful AgentArts data-plane fake. Sessions created through the
 * persistence service carry `space_id` on the head; message rows echo the
 * `session_id` the plugin's history guard validates. Search responses carry
 * caller-controlled hits in the selected envelope.
 */
function dataPlane({
  searchRecords = [],
  searchEnvelope = 'records',
  status,
  space = 'space-1',
  beforeRequest,
}: PlaneOptions = {}) {
  const sessions = new Map<string, SessionFixture>();
  const searches: Array<Record<string, unknown>> = [];
  const requests: Array<{ method: string | undefined; url: string | undefined; body: any }> = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
    });
    request.on('end', () => {
      const url = new URL(request.url!, 'http://127.0.0.1');
      const body = raw === '' ? undefined : JSON.parse(raw);
      requests.push({ method: request.method, url: request.url, body });
      beforeRequest?.(url.pathname);
      const code = status?.[request.url ?? ''] ?? status?.['*'];
      const send = (statusCode: number, payload?: unknown) => {
        response.writeHead(statusCode, { 'content-type': 'application/json' });
        response.end(statusCode === 204 ? undefined : JSON.stringify(payload));
      };
      const fail = (statusCode: number, codeName: string, message: string) =>
        send(statusCode, { error_code: codeName, error_msg: message });
      if (code) return fail(code, 'AgentArts.0102', 'fixture failure');
      if (request.method === 'POST' && url.pathname === `${BASE}/sessions`) {
        const id = String(body.id);
        if (sessions.has(id)) return fail(409, 'AgentArts.01020101', 'exists');
        sessions.set(id, {
          head: { ...body, space_id: space },
          rows: [],
        });
        return send(200, { ...body, space_id: space });
      }
      if (request.method === 'POST' && url.pathname === `${BASE}/memories/search`) {
        searches.push(body);
        return send(200, { [searchEnvelope]: searchRecords });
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
        const appended = body.messages.map((message: Record<string, unknown>, at: number) => ({
          ...message,
          // Echo the ownership and session id the history guard validates.
          session_id: decodeURIComponent(messages[1]!),
          space_id: space,
          seq: body.prev_seq + at + 1,
        }));
        found.rows.push(...appended);
        return send(200, { count: appended.length, messages: appended });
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
    sessions,
    searches,
    requests,
    ready: ready.then(() => undefined),
    close: () => ready.then(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  };
}

const header = (id: string, extra: Record<string, unknown> = {}): SessionHeader =>
  ({
    id: SessionId(id),
    version: SESSION_FORMAT_VERSION,
    createdAt: 1000,
    cwd: CWD,
    isSeeded: false,
    ...extra,
  }) as SessionHeader;

const userEvent = (seq: number, text: string) =>
  ({
    type: 'user/message',
    seq,
    time: 1000 + seq,
    surfaceOp: 'append',
    data: {
      id: 'u-' + seq,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    },
  }) as unknown as SessionEvent;

/** The DSH tool-exec context of the calling agent session. */
const execOf = (sessionId: string, cwd = CWD, signal?: AbortSignal) => ({
  agent: { session: { id: sessionId, header: { cwd } } },
  ...(signal ? { signal } : {}),
});

/** One summary record describing a stored session. */
const summaryRecord = (
  sessionId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: 'summary-' + sessionId,
  strategy_type: 'summary',
  space_id: 'space-1',
  actor_id: ACTOR,
  content: 'summary of ' + sessionId,
  session_id: sessionId,
  ...extra,
});

const hit = (record: Record<string, unknown>, score = 0.9) => ({ record, score });

interface Mount {
  plane: ReturnType<typeof dataPlane>;
  tools: Map<string, ToolDefinition>;
  persistence: DshSessionPersistence;
  history: ToolDefinition;
  dispose: () => void;
  writeSession: (id: string, texts: string[], extra?: Record<string, unknown>) => Promise<void>;
}

/** Mount the whole plugin (real apply) on a real Cordis context. */
async function mount(
  t: { onTestFinished(fn: () => unknown): void },
  plane: ReturnType<typeof dataPlane>,
  resolve?: (id: string) => Promise<{ actorId: string } | undefined>,
): Promise<Mount> {
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  t.onTestFinished(() => plane.close());
  await plane.ready;
  if (resolve) ctx.provide('memoryIdentity', { resolve });
  const tools = new Map<string, ToolDefinition>();
  ctx.provide('tools', {
    register: (definition: ToolDefinition) => {
      tools.set(definition.name, definition);
      return () => tools.delete(definition.name);
    },
  });
  await ctx.plugin({ name, inject, apply, Config } as unknown as Parameters<
    Context['plugin']
  >[0], {
    spaceId: 'space-1',
    apiKey: KEY,
    endpoint: plane.url,
    actorId: ACTOR,
    identity: { mode: resolve ? 'provider' : 'static' },
    memory: { enabled: true, tools: { enabled: true }, recall: { mode: 'off' } },
  } as DshConfig);
  const persistence = ctx.get('sessionPersistence') as DshSessionPersistence;
  const writeSession = async (id: string, texts: string[], extra = {}) => {
    const handle = await persistence.create(header(id, extra));
    try {
      await handle.append(texts.map((text, seq) => userEvent(seq, text)));
    } finally {
      await handle.close();
    }
  };
  // The calling agent session is itself a stored session: the tool verifies
  // it with the same history guard before any search or read.
  await writeSession(CALLER, ['caller turn']);
  const history = tools.get('huawei_session_history')!;
  return {
    plane,
    tools,
    persistence,
    history,
    dispose: () => ctx.fiber.dispose(),
    writeSession,
  };
}

test('an actor-filtered cloud summary without isolation metadata resolves to stored events', async (t) => {
  const plane = dataPlane({
    searchEnvelope: 'results',
    searchRecords: [hit(summaryRecord('query-target', { assistant_id: 'older-assistant' }))],
  });
  const run = await mount(t, plane);
  // The caller session exists (written at mount); its two turns are the
  // history under test.
  await run.writeSession('query-target', ['first message', 'second message']);

  const result = (await run.history.execute(
    { query: 'past work' },
    execOf(CALLER),
  )) as any;
  assert.equal(result.no_matching_summary, false);
  assert.equal(result.unreadable, 0);
  assert.equal(result.sessions.length, 1);
  const [window] = result.sessions;
  assert.equal(window.session_id, 'query-target');
  assert.equal(window.total_events, 2);
  assert.deepEqual(
    window.events.map((event: any) => [event.seq, event.type, event.text]),
    [
      [0, 'user/message', 'user: first message'],
      [1, 'user/message', 'user: second message'],
    ],
  );

  // One summary search, fixed shape; message pages for the window; and never
  // a GET /sessions directory listing.
  assert.equal(plane.searches.length, 1);
  const search = plane.searches[0]!;
  assert.equal(search.strategy_type, 'summary');
  assert.equal(search.top_k, 12);
  assert.equal(search.only_actived, true);
  assert.equal(search.actor_id, ACTOR);
  assert.ok(!('assistant_id' in search));
  assert.ok(
    plane.requests.every(
      (request) => !(request.method === 'GET' && request.url === `${BASE}/sessions`),
    ),
    'no GET /sessions directory listing',
  );
  // The summary text itself never enters the model output.
  assert.ok(!JSON.stringify(result).includes('summary of'));
});

test('a known session_id is read directly with no search request', async (t) => {
  const plane = dataPlane();
  const run = await mount(t, plane);
  await run.writeSession('direct-1', ['alpha', 'beta', 'gamma']);
  const before = plane.requests.length;
  const result = (await run.history.execute({ session_id: 'direct-1' }, execOf(CALLER))) as any;
  const targetReads = plane.requests.slice(before).filter(
    ({ method, url }) => method === 'GET' && url === `${BASE}/sessions/direct-1`,
  );
  assert.equal(targetReads.length, 3, 'open, range read and final verification');
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].session_id, 'direct-1');
  assert.equal(result.sessions[0].events.length, 3);
  assert.equal(plane.searches.length, 0);
  assert.ok(
    plane.requests.every(
      (request) => !(request.method === 'GET' && request.url === `${BASE}/sessions`),
    ),
    'no GET /sessions directory listing',
  );
});

test('history uses the caller identity without requiring live bindings for stored sources', async (t) => {
  const plane = dataPlane();
  const resolve = vi.fn(async (id: string) => ({ actorId: id === 'foreign' ? 'other' : ACTOR }));
  const run = await mount(t, plane, resolve);
  await run.writeSession('archive', ['previous work']);
  await run.writeSession('foreign', ['private work']);
  const caller = await run.persistence.open(SessionId(CALLER), 'write');
  resolve.mockClear();
  resolve.mockImplementation(async () => { throw new Error('provider offline'); });

  const read = (id: string) => run.history.execute({ session_id: id }, execOf(CALLER));
  const result = await read('archive') as { sessions: Array<{ events: Array<{ text: string }> }> };
  assert.match(result.sessions[0].events[0].text, /previous work/);
  assert.deepEqual(await read('foreign'), { no_matching_summary: false, unreadable: 1, sessions: [] });
  assert.equal(resolve.mock.calls.length, 0);
  await caller.close();

  resolve.mockImplementation(async (id) => ({ actorId: id === CALLER ? ACTOR : 'other' }));
  await read('archive');
  assert.deepEqual(resolve.mock.calls, [[CALLER]]);
});

test('pagination continues with session_id and offset, bounded per window', async (t) => {
  const plane = dataPlane();
  const run = await mount(t, plane);
  const texts = Array.from({ length: 30 }, (_, seq) => `event ${seq}`);
  await run.writeSession('paged-1', texts);
  const first = (await run.history.execute({ session_id: 'paged-1' }, execOf(CALLER))) as any;
  const [window] = first.sessions;
  // The default window is the tail 8 events; it reaches the end, so no
  // next_offset is advertised.
  assert.equal(window.events.length, 8);
  assert.equal(window.offset, 22);
  assert.equal(window.previous_offset, 14);
  assert.equal(window.events[0].seq, 22);
  assert.equal(window.next_offset, undefined);
  const second = (await run.history.execute(
    { session_id: 'paged-1', offset: 0, limit: 24 },
    execOf(CALLER),
  )) as any;
  assert.equal(second.sessions[0].events.length, 24);
  assert.equal(second.sessions[0].offset, 0);
  assert.equal(second.sessions[0].next_offset, 24);
  // limit is capped at the hard window maximum.
  const capped = (await run.history.execute(
    { session_id: 'paged-1', offset: 0, limit: 99 },
    execOf(CALLER),
  )) as any;
  assert.equal(capped.sessions[0].events.length, 24);
  // Integer values below the range are clamped to one event.
  const floored = (await run.history.execute(
    { session_id: 'paged-1', offset: 4, limit: -3 },
    execOf(CALLER),
  )) as any;
  assert.equal(floored.sessions[0].events.length, 1);
  assert.equal(floored.sessions[0].offset, 4);
});

test('mixed stored events project only text and page by raw positions', async (t) => {
  const plane = dataPlane();
  const run = await mount(t, plane);
  const secret = 'SECRET_MARK';
  const stored = (seq: number, type: string, data: Record<string, unknown>, extra = {}) =>
    ({ type, seq, time: 1000 + seq, data, ...extra }) as unknown as SessionEvent;
  const content = (text: string) => [{ type: 'text', text }];
  const append = { surfaceOp: 'append' };
  const modelContent = (seq: number, blocks: unknown[], stream: unknown[] = []) =>
    stored(seq, 'assistant/message', {
      turn: 0,
      step: 0,
      message: {
        id: `a${seq}`,
        role: 'assistant',
        source: { kind: 'model', provider: 'test-provider', model: 'test-model' },
        content: blocks,
      },
      stream,
    }, append);

  const mixed: SessionEvent[] = [
    stored(0, 'request/header', {
      header: {
        config: { provider: 'test-provider', model: 'test-model' },
        tools: [{ name: 'legacy_tool', description: secret }],
      },
      reason: 'initial',
    }),
    userEvent(1, 'real user question'),
    stored(2, 'user/message', {
      id: 'u2', role: 'user', source: { kind: 'agentarts-memory', form: 'recall' }, content: content(secret),
    }, append),
    modelContent(3, [
      { type: 'reasoning', text: secret },
      { type: 'text', text: 'assistant reply' },
      { type: 'tool-call', id: 'c1', name: 'hidden', arguments: secret },
    ], [{ type: 'reasoning-delta', text: secret }]),
    stored(4, 'tool/call', {
      turn: 0, step: 0, callId: 'c1', name: 'read_file', arguments: '{"path":"a.ts"}',
    }),
    stored(5, 'tool/result', {
      turn: 0,
      step: 0,
      message: {
        id: 'r1',
        role: 'tool',
        source: { kind: 'tool', callId: 'c1' },
        toolCallId: 'c1',
        content: content('tool result body'),
        isError: true,
      },
      error: { name: 'ToolError', code: 'E_TOOL', reason: secret },
      meta: { secret },
    }, append),
    stored(6, 'system/message', {
      turn: 0,
      step: 0,
      message: { id: 's1', role: 'system', source: { kind: 'system-prompt' }, content: content(secret) },
    }, append),
    stored(7, 'session/title-llm-request', { system: secret }, { ignorable: true }),
    ...([
      ['turn/start', { turn: 0 }],
      ['step/start', { turn: 0, step: 0 }],
      ['assistant/attempt', { turn: 0, step: 0, stream: [{ type: 'reasoning-delta', text: secret }] }],
      ['developer/message', {
        turn: 0, step: 0,
        message: { id: 'd1', role: 'developer', source: { kind: 'workspace' }, content: content(secret) },
      }, append],
      ['user/message', {
        id: 'u3', role: 'user', source: { kind: 'workspace-context', form: 'instructions' }, content: content(secret),
      }, append],
      ['assistant/message', {
        turn: 0, step: 0,
        message: {
          id: 'a2', role: 'assistant',
          source: { kind: 'model', provider: 'test-provider', model: 'test-model' },
          content: [{ type: 'reasoning', text: secret }],
        },
        stream: [{ type: 'reasoning-delta', text: secret }],
      }, append],
      ['step/end', { turn: 0, step: 0 }],
      ['turn/end', { turn: 0, reason: { kind: 'completed' } }],
    ] as Array<[string, Record<string, unknown>, Record<string, unknown>?]>)
      .map(([type, data, extra], at) => stored(8 + at, type, data, extra)),
  ];
  const handle = await run.persistence.create(header('mixed-1'));
  try {
    await handle.append(mixed);
  } finally {
    await handle.close();
  }

  const call = (args: Record<string, unknown>) =>
    run.history.execute({ session_id: 'mixed-1', ...args }, execOf(CALLER)) as Promise<any>;
  const first = await call({ offset: 0, limit: 8 });
  const w = first.sessions[0];
  assert.equal(w.total_events, 16);
  assert.deepEqual(w.events.map((item: any) => [item.seq, item.text]), [
    [1, 'user: real user question'],
    [3, 'assistant: assistant reply'],
    [4, 'read_file {"path":"a.ts"}'],
    [5, 'tool: tool result body'],
  ]);
  assert.equal(w.truncated, false);
  assert.equal(w.next_offset, 8, 'next offset advances by raw events, not projected count');
  assert.ok(!JSON.stringify(first).includes(secret), 'no internal or private text leaks');
  const firstText = run.history.output!.render!({}, first)[0]!.text;
  assert.match(
    firstText,
    /^Session mixed-1: conversation text at raw offset 0 \(16 raw events total\)\. Internal events are omitted\./,
  );
  assert.doesNotMatch(firstText, /stored events|window at offset|No events in this window|omitted raw events/);

  const tail = await call({});
  const [tailWindow] = tail.sessions;
  assert.equal(tailWindow.offset, 8);
  assert.deepEqual(tailWindow.events, []);
  assert.equal(tailWindow.truncated, false);
  assert.equal(tailWindow.previous_offset, 0);
  assert.equal(tailWindow.next_offset, undefined);
  const tailText = run.history.output!.render!({}, tail)[0]!.text;
  assert.match(tailText, /conversation text at raw offset 8 \(16 raw events total\)/);
  assert.match(tailText, /^No conversation text in this window\.$/m);
  assert.match(tailText, /Previous offset: 0\./);
  const back = await call({ offset: tailWindow.previous_offset, limit: 8 });
  assert.deepEqual(back.sessions[0].events.map((item: any) => item.seq), [1, 3, 4, 5]);
});

test('retrieved memory text is excluded from source evidence across page boundaries', async (t) => {
  const run = await mount(t, dataPlane());
  const handle = await run.persistence.create(header('previous-search'));
  const meta = run.history.output!.presentationMeta!({}, {});
  const events = [
    userEvent(0, 'original question'),
    {
      type: 'tool/call', seq: 1, time: 1001,
      data: { turn: 0, step: 0, callId: 'h', name: run.history.name, arguments: '{}' },
    },
    {
      type: 'tool/result', seq: 2, time: 1002, surfaceOp: 'append',
      data: {
        turn: 0, step: 0, meta,
        message: {
          id: 'r', role: 'tool', source: { kind: 'tool', callId: 'h' },
          toolCallId: 'h', content: [{ type: 'text', text: 'earlier retrieval' }], isError: false,
        },
      },
    },
  ];
  try {
    await handle.append(events as SessionEvent[]);
  } finally {
    await handle.close();
  }
  for (const offset of [0, 2]) {
    const result = await run.history.execute(
      { session_id: 'previous-search', offset }, execOf(CALLER),
    ) as any;
    const window = result.sessions[0];
    assert.equal(window.total_events, 3);
    assert.deepEqual(window.events.map((event: SessionEvent) => event.seq), offset ? [] : [0]);
  }
});

test('a different working directory reads nothing and reports no session ids', async (t) => {
  const plane = dataPlane({
    searchRecords: [hit(summaryRecord('other-cwd-session'))],
  });
  const run = await mount(t, plane);
  await run.writeSession('other-cwd-session', ['stored elsewhere']);
  // The candidate's stored header records a different working directory than
  // the caller's own; the read is refused at open, before any message page.
  plane.sessions.get('other-cwd-session')!.head.meta.harness.header.cwd = '/elsewhere';
  // Warm the caller probe so the count below isolates the candidate's reads.
  await run.history.execute({ query: 'warmup' }, execOf(CALLER));
  const before = plane.requests.length;
  const result = (await run.history.execute({ query: 'q' }, execOf(CALLER))) as any;
  assert.equal(result.sessions.length, 0);
  assert.ok(result.unreadable >= 1);
  // The rejected id never leaks into the output.
  assert.ok(!JSON.stringify(result).includes('other-cwd-session'));
  // A stored session whose recorded cwd differs from the caller's own is
  // refused at its stat (the session head read), before any message page.
  const after = plane.requests.slice(before);
  assert.equal(after.length, 4);
  assert.ok(
    after.every((request) => !request.url?.includes('other-cwd-session/messages')),
    'no message page read for a mismatched workspace',
  );
});

test('an identity mismatch refuses the read even in the same directory', async (t) => {
  const plane = dataPlane({
    searchRecords: [hit(summaryRecord('foreign-owner'))],
  });
  const run = await mount(t, plane);
  // The session is created under this mount's identity; flip the stored
  // owner afterwards to simulate a foreign-owned session.
  await run.writeSession('foreign-owner', ['foreign history']);
  plane.sessions.get('foreign-owner')!.head.actor_id = 'someone-else';
  const result = (await run.history.execute(
    { query: 'q' },
    execOf(CALLER),
  )) as any;
  assert.equal(result.sessions.length, 0);
  assert.ok(!JSON.stringify(result).includes('foreign history'));
});

test('a caller whose stored session cannot be verified reads nothing at all', async (t) => {
  const plane = dataPlane({
    searchRecords: [hit(summaryRecord('query-target'))],
  });
  const run = await mount(t, plane);
  // The caller's own stored session turns foreign: the pre-search probe
  // must refuse before the search or any read happens.
  plane.sessions.get(CALLER)!.head.actor_id = 'someone-else';
  await assert.rejects(run.history.execute({ query: 'q' }, execOf(CALLER)), {
    name: 'MemoryError',
    code: 'conflict',
  });
  assert.equal(plane.searches.length, 0, 'no search before the caller is verified');
});

test('summary leads require a matching actor and a valid record.session_id', async (t) => {
  const plane = dataPlane({
    searchRecords: [
      hit({ actor_id: ACTOR, session_id: 'actor-match' }),
      { actor_id: ACTOR, session_id: 'flat-alias', score: 0.9 },
      hit({ actor_id: ACTOR, id: 'record-id-only' }),
      hit(summaryRecord('..')),
      hit(summaryRecord('missing-actor', { actor_id: undefined })),
      hit(summaryRecord('empty-actor', { actor_id: '' })),
      hit(summaryRecord('wrong-actor', { actor_id: 'another-actor' })),
      hit(summaryRecord('invalid-actor', { actor_id: [ACTOR] })),
      hit(summaryRecord('unreadable-target')),
    ],
  });
  const run = await mount(t, plane);
  await run.writeSession('actor-match', ['matching body']);
  await run.writeSession('wrong-actor', ['hidden by summary actor']);
  await run.writeSession('unreadable-target', ['hidden body']);
  plane.sessions.get('unreadable-target')!.head.meta.harness.header.cwd = '/elsewhere';
  const before = plane.requests.length;
  const result = (await run.history.execute({ query: 'q' }, execOf(CALLER))) as any;
  assert.deepEqual(
    result.sessions.map((session: any) => session.session_id),
    ['actor-match'],
  );
  assert.ok(plane.requests.slice(before).every((request) => !request.url?.includes('/wrong-actor')));
  assert.equal(result.unreadable, 8);
  const rendered = run.history.output!.render!({}, result)[0]!.text;
  assert.match(rendered, /Unverified or unreadable sources: 8\./);
  assert.doesNotMatch(rendered, /could not be read|matching session\(s\)|another session/i);
});

test('the first candidate is discarded when its permission changes during a later read', async (t) => {
  const status: Record<string, number> = {};
  const firstPath = `${BASE}/sessions/first-source`;
  const plane = dataPlane({
    status,
    searchRecords: [hit(summaryRecord('first-source')), hit(summaryRecord('second-source'))],
    beforeRequest(path) {
      if (path === `${BASE}/sessions/second-source` && plane.searches.length) status[firstPath] = 403;
    },
  });
  const run = await mount(t, plane);
  await run.writeSession('first-source', ['first private text']);
  await run.writeSession('second-source', ['second readable text']);
  const result = (await run.history.execute({ query: 'related work' }, execOf(CALLER))) as any;
  assert.deepEqual(result.sessions.map((session: any) => session.session_id), ['second-source']);
  assert.equal(result.unreadable, 1);
  assert.doesNotMatch(JSON.stringify(result), /first-source|first private text/);
});

test('the search scanner ignores records beyond its requested hit cap', async (t) => {
  const plane = dataPlane({
    searchRecords: [
      ...Array.from({ length: 12 }, () => hit(summaryRecord('invalid', { actor_id: undefined }))),
      hit(summaryRecord('overflow')),
    ],
  });
  const run = await mount(t, plane);
  await run.writeSession('overflow', ['out of range']);
  const before = plane.requests.length;
  const result = (await run.history.execute({ query: 'find work' }, execOf(CALLER))) as any;
  assert.deepEqual(result, { no_matching_summary: false, unreadable: 12, sessions: [] });
  assert.ok(plane.requests.slice(before).every((request) => !request.url?.includes('/overflow')));
});

test('duplicate session sources are deduplicated and at most three sessions are read', async (t) => {
  const plane = dataPlane({
    searchRecords: [
      hit(summaryRecord('dup-1')),
      hit(summaryRecord('dup-1')),
      hit(summaryRecord('session-2')),
      hit(summaryRecord('session-3')),
      hit(summaryRecord('session-4')),
    ],
  });
  const run = await mount(t, plane);
  for (const id of ['dup-1', 'session-2', 'session-3', 'session-4'])
    await run.writeSession(id, ['body of ' + id]);
  const result = (await run.history.execute({ query: 'q' }, execOf(CALLER))) as any;
  assert.deepEqual(
    result.sessions.map((session: any) => session.session_id),
    ['dup-1', 'session-2', 'session-3'],
  );
});

test('no summary hits report no_matching_summary without reads', async (t) => {
  const plane = dataPlane({ searchRecords: [] });
  const run = await mount(t, plane);
  const before = plane.requests.length;
  const result = (await run.history.execute({ query: 'nothing matching' }, execOf(CALLER))) as any;
  assert.equal(result.no_matching_summary, true);
  assert.equal(result.sessions.length, 0);
  assert.equal(result.unreadable, 0);
  // Beyond the caller probe, only the search request was issued.
  assert.equal(plane.requests.length - before, 3);
});

test('an upstream search failure surfaces a sanitized memory failure', async (t) => {
  const plane = dataPlane({ status: { [`${BASE}/memories/search`]: 500 } });
  const run = await mount(t, plane);
  await assert.rejects(run.history.execute({ query: 'q' }, execOf(CALLER)), {
    name: 'MemoryError',
    code: 'server',
  });
  // A 401 on the search is an upstream failure, not a silent empty result.
  const unauthorized = dataPlane({ status: { [`${BASE}/memories/search`]: 401 } });
  const second = await mount(t, unauthorized);
  await assert.rejects(second.history.execute({ query: 'q' }, execOf(CALLER)), {
    name: 'MemoryError',
    code: 'unauthorized',
  });
});

test('an unsupported history version is unreadable and releases the reader', async (t) => {
  const plane = dataPlane();
  const run = await mount(t, plane);
  await run.writeSession('future', ['newer format']);
  plane.sessions.get('future')!.head.meta.harness.header.version = 'unsupported';
  const result = await run.history.execute({ session_id: 'future' }, execOf(CALLER));
  assert.deepEqual(result, { no_matching_summary: false, unreadable: 1, sessions: [] });
  assert.equal(run.persistence.handles.size, 0);
});

test('a missing direct-read target is uniformly unreadable', async (t) => {
  const plane = dataPlane();
  const run = await mount(t, plane);
  const result = (await run.history.execute({ session_id: 'absent' }, execOf(CALLER))) as any;
  assert.deepEqual(result, { no_matching_summary: false, unreadable: 1, sessions: [] });
  const rendered = run.history.output!.render!({}, result)[0]!.text;
  assert.equal(rendered, 'Unverified or unreadable sources: 1.');
});

test('host cancellation aborts the call and releases the read handle', async (t) => {
  const controller = new AbortController();
  const cancelled = new Error('cancelled during the range request');
  let reachedRange = false;
  const plane = dataPlane({
    beforeRequest(path) {
      if (path !== `${BASE}/sessions/cancel-1/messages` || controller.signal.aborted) return;
      const request = plane.requests.at(-1);
      if (request?.method !== 'GET' || !request.url?.includes('limit=2')) return;
      reachedRange = true;
      controller.abort(cancelled);
    },
  });
  const run = await mount(t, plane);
  await run.writeSession('cancel-1', ['first', 'second']);
  await assert.rejects(
    run.history.execute({ session_id: 'cancel-1' }, execOf(CALLER, CWD, controller.signal)),
    (error) => error === cancelled,
  );
  assert.equal(reachedRange, true);
  await vi.waitFor(() => assert.equal(run.persistence.handles.size, 0));
  const result = (await run.history.execute({ session_id: 'cancel-1' }, execOf(CALLER))) as any;
  assert.equal(result.sessions.length, 1);
});

test('invalid arguments are parameter errors', async (t) => {
  const plane = dataPlane();
  const run = await mount(t, plane);
  const before = plane.requests.length;
  for (const args of [{}, { query: 'api_key=example' }, { query: 'api_key=example', session_id: 'a' }]) {
    await assert.rejects(run.history.execute(args, execOf(CALLER)), /provide query or session_id|empty/);
  }
  assert.equal(plane.requests.length, before);
  await assert.rejects(
    run.history.execute({ query: 'q', session_id: 'a' }, execOf(CALLER)),
    /not both/,
  );
  await assert.rejects(
    run.history.execute({ session_id: 'not a valid id!' }, execOf(CALLER)),
    /valid session id/,
  );
  await assert.rejects(
    run.history.execute({ query: 'q', offset: -1 }, execOf(CALLER)),
    /non-negative integer/,
  );
});

test('a non-integer or wrongly typed limit is rejected before any remote request', async (t) => {
  const plane = dataPlane();
  const run = await mount(t, plane);
  const limitSchema = (run.history.parameters as {
    properties?: { limit?: { type?: unknown; description?: unknown } };
  }).properties?.limit;
  assert.equal(limitSchema?.type, 'integer');
  assert.match(String(limitSchema?.description ?? ''), /Raw events scanned per session/);
  assert.match(String(limitSchema?.description ?? ''), /default 8/);
  assert.match(String(limitSchema?.description ?? ''), /clamped to 1-24/);
  assert.match(String(limitSchema?.description ?? ''), /16-24/);
  const before = plane.requests.length;
  for (const limit of [1.5, '8', null, true, [], {}, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      run.history.execute({ query: 'q', limit }, execOf(CALLER)),
      /limit must be an integer/,
    );
    await assert.rejects(
      run.history.execute({ session_id: 'direct-1', limit }, execOf(CALLER)),
      /limit must be an integer/,
    );
  }
  assert.equal(plane.requests.length, before, 'a bad limit reaches no AgentArts request');
});

test('a session without a calling agent session is refused', async (t) => {
  const plane = dataPlane();
  const run = await mount(t, plane);
  await assert.rejects(run.history.execute({ query: 'q' }, undefined), {
    name: 'MemoryError',
    code: 'conflict',
  });
  await assert.rejects(run.history.execute({ query: 'q' }, { agent: { session: { id: 'x' } } }), {
    name: 'MemoryError',
    code: 'conflict',
  });
});

test('a fork window starts at the child events and clamps prefix offsets', async (t) => {
  const plane = dataPlane();
  const run = await mount(t, plane);
  // A stored session whose harness metadata declares a fork prefix: the
  // readable window starts at the child's own events, because the inherited
  // prefix may originate from another working directory.
  const parent = 'fork-parent';
  await run.writeSession(parent, ['parent body']);
  const child = 'fork-child';
  await run.writeSession(child, ['child one', 'child two']);
  const stored = plane.sessions.get(child)!.head;
  const harness = stored.meta.harness;
  harness.inherited_event_count = 1;
  harness.initial_event_count = 3;
  harness.header = { ...harness.header, isSeeded: true };
  // The parent's first row stands in as the inherited prefix row, re-id'd
  // for its position in the child's log.
  const rows = plane.sessions.get(child)!.rows;
  rows.unshift({ ...plane.sessions.get(parent)!.rows[0]!, session_id: child });
  for (const [at, row] of rows.entries()) {
    row.seq = at + 1;
    row.id = 'hmsg-' + at;
    // The encoded event payload (a data part) carries its own copy of seq.
    row.parts = row.parts.map((part) => {
      const data = part.data as { kind?: string; content?: unknown } | undefined;
      return part.type === 'data' && data?.kind === 'custom' && typeof data.content === 'string'
        ? {
            ...part,
            data: { ...data, content: data.content.replace(/"seq":\d+/, `"seq":${at}`) },
          }
        : part;
    });
  }
  // The head must report the full stored length (prefix included).
  stored.meta.harness.initial_event_count = rows.length;
  const result = (await run.history.execute(
    { session_id: child, offset: 0 },
    execOf(CALLER),
  )) as any;
  assert.equal(result.sessions.length, 1);
  const [window] = result.sessions;
  // Offset 0 is inside the inherited prefix: clamped to the floor.
  assert.equal(window.offset, 1);
  assert.deepEqual(
    window.events.map((event: any) => event.seq),
    [1, 2],
  );
});

test('the extraction origin list includes the history tool name', async (t) => {
  const plane = dataPlane();
  const run = await mount(t, plane);
  assert.ok(run.persistence.journal.toolOrigin);
  assert.equal(
    run.persistence.journal.toolOrigin.classify('any-session', {
      type: 'tool/call',
      payload: { type: 'tool/call', data: { name: 'huawei_session_history', callId: 'c1' } },
    }),
    'memory',
  );
  assert.equal(
    run.persistence.journal.toolOrigin.classify('any-session', {
      type: 'tool/call',
      payload: { type: 'tool/call', data: { name: 'some_other_tool', callId: 'c2' } },
    }),
    'foreign',
  );
});

test('the tool renders a compact text summary and validates its output schema', async (t) => {
  const plane = dataPlane();
  const run = await mount(t, plane);
  await run.writeSession('render-1', ['rendered body']);
  const value = await run.history.execute({ session_id: 'render-1' }, execOf(CALLER));
  const blocks = run.history.output!.render!({}, value);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0]!.text, /^Session render-1: conversation text at raw offset 0 \(1 raw events total\)\. Internal events are omitted\./);
  assert.match(blocks[0]!.text, /rendered body/);
  assert.doesNotMatch(blocks[0]!.text, /omitted raw events/);
  // The schema describes exactly the canonical output.
  assert.deepEqual(Object.keys(run.history.output!.schema.properties!), [
    'no_matching_summary',
    'unreadable',
    'sessions',
  ]);
});
