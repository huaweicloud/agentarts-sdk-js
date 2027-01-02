import { Context } from '@deepseek-ai/cordis';
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';
import { startStub } from './stub.js';
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session';
import { SETTING_POLICIES } from '../../../../packages/dsh-agentarts-memory/src/shared/connection-check.js';
import { SessionStoreError } from '../../../../packages/dsh-agentarts-memory/src/shared/session-store-error.js';
import { CLEANUP_TIMEOUT_MS } from '../../../../packages/dsh-agentarts-memory/src/storage-probe.js';
/** The route's separate cleanup window: probe deadline plus slack. */
const CLEANUP_WINDOW = CLEANUP_TIMEOUT_MS + 500;
import {
  changesBetween,
  resolveConnection,
} from '../../../../packages/dsh-agentarts-memory/src/connection-settings.js';
import {
  type DshConfig,
  apply,
  Config,
} from '../../../../packages/dsh-agentarts-memory/src/index.js';
import { makeCtx, configured, userMessage } from './plugin-fixture.js';

async function mountCheck(config: DshConfig, services: Record<string, unknown> = {}) {
  const handlers = new Map<string, (request: Request) => Promise<Response>>();
  const host = {
    ...services,
    connection: {
      fetch: {
        register(route: {
          path: string;
          methods: string[];
          requestBody?: string;
          fetch: (request: Request) => Promise<Response>;
        }) {
          assert.ok(
            route.path === '/api/dsh-agentarts-memory/check' ||
              route.path === '/api/dsh-agentarts-memory/status' ||
              route.path === '/api/dsh-agentarts-memory/recall-progress',
          );
          assert.deepEqual(
            route.methods,
            [
              route.path.endsWith('/status') || route.path.endsWith('/recall-progress')
                ? 'GET'
                : 'POST',
            ],
          );
          assert.equal(route.requestBody, 'buffered');
          handlers.set(route.path, route.fetch);
        },
      },
    },
  } as Record<string, unknown>;
  const { ctx, log, configChanged } = makeCtx(host);
  ctx.inject = (names, install) => {
    assert.deepEqual(names, ['connection']);
    install(ctx);
  };
  await apply(ctx, config);
  const persistence = log.journal
    ? new DshSessionPersistence(
        Object.assign(Object.create(ctx), {
          reflect: { provide: () => () => {}, get: () => undefined },
        }),
        log.journal,
      )
    : undefined;
  host.sessionPersistence = persistence;
  return {
    log,
    persistence,
    configChanged,
    host,
    dispose: () => {
      for (const dispose of [...log.effects]) dispose();
    },
    status: async () => {
      const handler = handlers.get('/api/dsh-agentarts-memory/status')!;
      const result = await handler(
        new Request('https://dsh.example/api/dsh-agentarts-memory/status'),
      );
      assert.equal(result.status, 200);
      return result.json() as Promise<{ ok?: boolean; ready?: boolean; list?: string; create?: string }>;
    },
    check: async (draft: object, signal?: AbortSignal) => {
      const handler = handlers.get('/api/dsh-agentarts-memory/check')!;
      const result = await handler(
        new Request('https://dsh.example/api/dsh-agentarts-memory/check', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(draft),
          ...(signal ? { signal } : {}),
        }),
      );
      assert.equal(result.status, 200);
      return result.json();
    },
  };
}

test('a stale invalid reference stays inert beside a literal key until the key is removed', async () => {
  const { requests } = dataPlane();
  const run = await mountCheck({
    spaceId: 'saved-space',
    apiKey: 'saved-key',
    apiKeyEnv: 'bad-ref',
  });
  try {
    const endpoint = 'https://memory.cn-southwest-2.huaweicloud-agentarts.com';
    // The saved reference is shadowed by the literal key: rotating the key
    // or editing other settings must not trip over the stale name.
    assert.deepEqual(await run.check({ endpoint }), { ok: true });
    assert.deepEqual(await run.check({ endpoint, apiKey: 'next-key' }), { ok: true });
    assert.equal(
      requests.every((row) => /Bearer (saved|next)-key/.test(row.key)),
      true,
    );
    // Removing the literal key makes the saved reference the live source,
    // and its invalid name is now a blocking error.
    assert.deepEqual(await run.check({ endpoint, apiKey: '' }), { error: 'invalidReference' });
  } finally {
    run.dispose();
  }
});

test('setup check validates missing values, reuses the redacted key and never starts persistence', async () => {
  const run = await mountCheck({ spaceId: 'saved-space', apiKey: 'saved-key' });
  const { requests } = dataPlane();
  try {
    assert.deepEqual(await run.check({}), { error: 'missingEndpoint' });
    assert.deepEqual(await run.check({ spaceId: '   ' }), { error: 'missingSpace' });
    assert.deepEqual(await run.check({ endpoint: 'https://memory.example/v1' }), {
      error: 'invalidEndpoint',
    });
    assert.deepEqual(await run.check({ endpoint: 'https://other.example' }), {
      error: 'newOrigin',
    });
    const endpoint = 'https://memory.cn-southwest-2.huaweicloud-agentarts.com';
    assert.deepEqual(await run.check({ endpoint, apiKey: '' }), { error: 'missingKey' });
    assert.deepEqual(await run.check({ endpoint, apiKeyEnv: 'bad-ref' }), {
      error: 'invalidReference',
    });
    assert.deepEqual(await run.check({ endpoint, 'identity.mode': 'provider' }), {
      error: 'missingProvider',
    });
    assert.equal(requests.length, 0);
    assert.deepEqual(await run.check({ endpoint }), { ok: true });
    assert.equal(requests[0]!.path, '/v1/core/spaces/saved-space/sessions');
    assert.ok(requests.every((row) => row.key === 'Bearer saved-key'));
    assert.equal(run.log.journal, undefined);
  } finally {
    run.dispose();
  }
});

test('a stale invalid reference stays inert beside IAM in the check', async () => {
  const { requests } = dataPlane();
  const run = await mountCheck({ spaceId: 'saved-space', apiKey: 'saved-key' });
  try {
    // IAM never consults the reference: a malformed name left beside an IAM
    // draft does not block validation the way it does for the key source.
    assert.deepEqual(
      await run.check({
        endpoint: 'https://memory.cn-southwest-2.huaweicloud-agentarts.com',
        authType: 'IAM',
        apiKeyEnv: 'bad-ref',
      }),
      { ok: true },
    );
    assert.match(requests[0]!.key, /^V11-HMAC-SHA256 /);
  } finally {
    run.dispose();
  }
});

test('check rejects non-list responses and conflicting environment overrides', async () => {
  const stub = await startStub({ body: { message: 'not a session page' } });
  vi.stubEnv('AGENTARTS_MEMORY_SPACE_ID', 'overridden');
  const run = await mountCheck(configured(stub.url));
  try {
    assert.deepEqual(await run.check({ spaceId: 'other' }), { error: 'environmentConflict' });
    assert.equal(stub.requests.length, 0);
    assert.deepEqual(await run.check({}), { error: 'checkFailed' });
    assert.match(stub.requests[0].url!, /spaces\/overridden\//);
  } finally {
    run.dispose();
    await stub.close();
  }
});

test('the status route reports readiness and sanitized storage faults without raw detail', async () => {
  // Complete configuration wires the plugin at once: the service is mounted.
  const ready = await mountCheck(configured('http://127.0.0.1:1'));
  try {
    assert.ok(ready.log.journal, 'the plugin wired');
    // Healthy: the optional fields are omitted entirely, so the historical
    // `{ ok, ready }` shape (and its compatibility test) holds.
    assert.deepEqual(await ready.status(), { ok: true, ready: true });
    // A 401 listing latches the sanitized code; no upstream text is served.
    const token = (ready.host.sessionPersistence as DshSessionPersistence).health.begin('list');
    (ready.host.sessionPersistence as DshSessionPersistence).health.observe(
      'list',
      new SessionStoreError('request_failed', 'account is unavailable (private detail)', {
        status: 401,
      }),
      undefined,
      token,
    );
    assert.deepEqual(await ready.status(), { ok: true, ready: true, list: 'auth' });
    // A successful listing clears it again.
    (ready.host.sessionPersistence as DshSessionPersistence).health.resolve('list', undefined, token);
    assert.deepEqual(await ready.status(), { ok: true, ready: true });
  } finally {
    ready.dispose();
  }

  // A half-configured plugin parks in setup-pending mode: the route still
  // answers (it registers independently of persistence) but reports not
  // ready, so the client keeps waiting for the handoff. No persistence
  // service means no fault fields at all.
  const pending = await mountCheck({ spaceId: 'space-1', apiKey: 'saved-key' });
  try {
    assert.equal(pending.log.journal, undefined, 'the plugin is parked');
    assert.deepEqual(await pending.status(), { ok: true, ready: false });
  } finally {
    pending.dispose();
  }
});

afterEach(() => vi.restoreAllMocks());

function mirror<T>(value: T) {
  return {
    get: () => value,
    [Symbol.for('cosmokit.volatile.write')]: (next: T) => {
      value = next;
    },
  };
}

const header = (id: string): SessionHeader => ({
  id: SessionId(id),
  version: SESSION_FORMAT_VERSION,
  createdAt: 1000,
  isSeeded: false,
});
const event = (seq: number) =>
  ({
    type: 'user/message',
    seq,
    time: 1000 + seq,
    surfaceOp: 'append',
    data: {
      id: 'u-' + seq,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'hi' }],
    },
  }) as unknown as SessionEvent;

function settings() {
  return {
    spaceId: 'one',
    endpoint: 'https://memory.example',
    actorId: 'actor',
    assistantId: 'dsh',
    apiKey: 'initial',
    apiKeyEnv: 'AGENTARTS_MEMORY_API_KEY',
    restartRequired: mirror(false),
    authenticationGeneration: mirror(0),
  };
}

/** Emulate a scoped credential that can list an empty directory yet fail a specific operation. */
function dataPlane() {
  const sessions = new Map<string, { head: Record<string, unknown>; rows: object[] }>();
  const requests: { method: string; path: string; key: string; body: Record<string, unknown> }[] =
    [];
  const state = {
    search: undefined as ((key: string) => Promise<Response>) | undefined,
    directory: false,
    deny: '',
    appendStatus: 0,
    committed: false,
    listStatus: 0,
    deleteStatus: 0,
    parkDelete: false,
    releaseDelete: [] as Array<() => void>,
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (path === '/v1/metadata/securitykey') {
      return Response.json({
        access: 'mock-access',
        secret: 'mock-secret',
        securitytoken: 'mock-token',
        expires_at: new Date(Date.now() + 300000).toISOString(),
      });
    }
    const method = init?.method ?? 'GET';
    const key = new Headers(init?.headers).get('authorization') ?? '';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path, key, body });
    const error = (status: number) => Response.json({ error_msg: 'private detail' }, { status });
    if (path.endsWith('/memories/search'))
      return state.search?.(key) ?? Response.json({ records: [] });
    if (path.endsWith('/sessions')) {
      if (method === 'GET')
        return state.listStatus
          ? error(state.listStatus)
          : Response.json({
              items: state.directory ? [...sessions.values()].map((entry) => entry.head) : [],
            });
      sessions.set(body.id, { head: body, rows: [] });
      return Response.json(body);
    }
    const id = path.split('/sessions/')[1]!.split('/')[0]!;
    const session = sessions.get(id);
    if (!session) return error(404);
    if (method === 'DELETE') {
      if (state.parkDelete && path.includes('dsh-check-')) {
        await new Promise<void>((resolve) => state.releaseDelete.push(resolve));
      }
      if (state.deleteStatus && path.includes('dsh-check-')) return error(state.deleteStatus);
      sessions.delete(id);
      return new Response(null, { status: 204 });
    }
    if (key === 'Bearer candidate' && path.endsWith(state.deny) && state.deny) return error(403);
    if (!path.endsWith('/messages')) return Response.json(session.head);
    if (method === 'GET') {
      const offset = Number(url.searchParams.get('offset'));
      const count = Number(url.searchParams.get('limit'));
      return Response.json({
        items: session.rows.slice(offset, offset + count),
        offset,
        total: session.rows.length,
      });
    }
    const status = key === 'Bearer initial' ? state.appendStatus : 0;
    if (status && !state.committed) return error(status);
    const messages = body.messages.map((row: object, i: number) => ({
      ...row,
      seq: session.rows.length + i + 1,
    }));
    session.rows.push(...messages);
    return status ? error(status) : Response.json({ count: messages.length, messages });
  });
  return { sessions, requests, state };
}

test('first setup requires a new host even after validation and save', async () => {
  const { sessions } = dataPlane();
  const config = { ...settings(), spaceId: '' };
  const run = await mountCheck(config);
  assert.deepEqual(await run.check({ spaceId: 'one' }), { ok: true });
  assert.equal(sessions.size, 0);
  config.spaceId = 'one';
  run.configChanged([['spaceId']]);
  assert.deepEqual(await run.status(), { ok: true, ready: false });
  assert.equal(config.restartRequired.get(), true);
  const restarted = await mountCheck(config);
  assert.equal(config.restartRequired.get(), false);
  assert.deepEqual(await restarted.status(), { ok: true, ready: true });
});

test.each(['spaceId', 'endpoint', 'actorId', 'assistantId'] as const)(
  '%s remains bound until restart and reverting clears the banner',
  async (field) => {
    const { requests } = dataPlane();
    const config = settings();
    const initial = config[field];
    const run = await mountCheck(config);
    const handle = await run.persistence!.create(header('active'));
    config[field] = field === 'endpoint' ? 'https://other.example' : 'other';
    run.configChanged([[field]]);
    assert.equal(config.restartRequired.get(), true);
    await handle.append([event(0)]);
    await run.log.tools[0]!.execute({ query: 'check scope' }, undefined);
    assert.ok(requests.every((r) => r.path.includes('/spaces/one/')));
    assert.equal(requests.at(-1)!.body.actor_id, 'actor');
    assert.equal(requests.at(-1)!.body.assistant_id, 'dsh');
    assert.equal(run.log.journal!.storageNamespace, 'https://memory.example/v1/core/spaces/one');
    config[field] = initial;
    run.configChanged([[field]]);
    assert.equal(config.restartRequired.get(), false);
    await handle.close();
  },
);

test('a pending destination and credentials saved separately take effect together', async () => {
  const { requests } = dataPlane();
  const config = settings();
  const run = await mountCheck(config);
  await run.persistence!.create(header('active'));
  config.spaceId = 'two';
  run.configChanged([['spaceId']]);
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
  assert.ok(
    requests.slice(1).every((r) => r.path.includes('/spaces/two/') && !r.path.includes('active')),
  );
  config.apiKey = 'candidate';
  run.configChanged([['apiKey']]);
  assert.equal(config.authenticationGeneration.get(), 0);
  await run.log.journal!.listSessions().next();
  assert.equal(requests.at(-1)!.key, 'Bearer initial');
  const restarted = await mountCheck(config);
  await restarted.log.journal!.listSessions().next();
  assert.equal(requests.at(-1)!.key, 'Bearer candidate');
  assert.match(requests.at(-1)!.path, /spaces\/two/);
});

test('rotation fails closed when the running persistence cannot be identified', async () => {
  const { requests, sessions } = dataPlane();
  const config = settings();
  const run = await mountCheck(config);
  const handle = await run.persistence!.create(header('active'));
  // A client is running and the change is a pure credential rotation, but the
  // sessionPersistence service no longer owns this scope's journal: the live
  // handles cannot be verified, so the check refuses (fail closed) instead of
  // probing with temporary writes and minting an approval.
  run.host.sessionPersistence = { journal: {} };
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { error: 'busy' });
  // No probe session was created and no approval exists: the matching save
  // cannot rotate the running credential.
  assert.deepEqual([...sessions.keys()], ['active']);
  config.apiKey = 'candidate';
  run.configChanged([['apiKey']]);
  assert.equal(config.authenticationGeneration.get(), 0);
  await handle.close();
});

test('validation alone cannot rotate and a matching save rotates once', async () => {
  const { requests, sessions } = dataPlane();
  const config = settings();
  const run = await mountCheck(config);
  const handle = await run.persistence!.create(header('active'));
  await handle.append([event(0)]);
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
  assert.deepEqual([...sessions.keys()], ['active']);
  assert.equal(requests.filter((r) => r.method === 'DELETE').length, 1);
  await run.log.journal!.listSessions().next();
  assert.equal(requests.at(-1)!.key, 'Bearer initial');
  config.apiKey = 'candidate';
  run.configChanged([['apiKey']]);
  run.configChanged([['memory', 'enabled']]);
  assert.equal(config.authenticationGeneration.get(), 1);
  assert.equal(config.restartRequired.get(), false);
  await handle.append([event(1)]);
  assert.equal(requests.at(-1)!.key, 'Bearer candidate');
  await handle.close();
});

test.each(['active', 'active/messages'])(
  'empty listing cannot prove read access to %s',
  async (deny) => {
    const { requests, state } = dataPlane();
    const config = settings();
    const run = await mountCheck(config);
    const handle = await run.persistence!.create(header('active'));
    state.deny = deny;
    assert.deepEqual(await run.check({ apiKey: 'candidate' }), { error: 'activeDenied' });
    assert.equal(
      requests.some((request) => request.method === 'DELETE'),
      false,
    );
    await handle.append([event(0)]);
    assert.equal(requests.at(-1)!.key, 'Bearer initial');
    await handle.close();
  },
);

test.each(['new handle', 'new append', 'unverified key', 'intervening save'])(
  '%s invalidates the approval before commit',
  async (change) => {
    dataPlane();
    const config = settings();
    const run = await mountCheck(config);
    const handle = await run.persistence!.create(header('active'));
    assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
    if (change === 'new handle') await run.persistence!.open(SessionId('active'), 'read');
    if (change === 'new append') await handle.append([event(0)]);
    if (change === 'intervening save') run.configChanged([['memory', 'enabled']]);
    config.apiKey = change === 'unverified key' ? 'unknown' : 'candidate';
    run.configChanged([['apiKey']]);
    assert.equal(config.authenticationGeneration.get(), 0);
    assert.equal(config.restartRequired.get(), true);
  },
);

test.each([401, 403])(
  'rotation resumes a paused %i batch with the original bytes and key',
  async (status) => {
    const { requests, state, sessions } = dataPlane();
    const config = settings();
    const run = await mountCheck(config);
    const handle = await run.persistence!.create(header('active'));
    state.appendStatus = status;
    await assert.rejects(handle.append([event(0)]));
    const second = handle.append([event(1)]);
    assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
    config.apiKey = 'candidate';
    run.configChanged([['apiKey']]);
    await second;
    await handle.close();
    const appends = requests.filter(
      (row) => row.method === 'POST' && row.path.endsWith('/active/messages'),
    );
    assert.deepEqual(appends[0]!.body, appends[1]!.body);
    assert.equal(appends[1]!.key, 'Bearer candidate');
    assert.equal(sessions.get('active')!.rows.length, 2);
  },
);

test('a confirmed commit is reconciled without replay', async () => {
  const { requests, state } = dataPlane();
  const config = settings();
  const run = await mountCheck(config);
  const handle = await run.persistence!.create(header('active'));
  state.appendStatus = 403;
  state.committed = true;
  await assert.rejects(handle.append([event(0)]));
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
  config.apiKey = 'candidate';
  run.configChanged([['apiKey']]);
  await handle.close();
  assert.equal(
    requests.filter((row) => row.method === 'POST' && row.path.endsWith('/active/messages')).length,
    1,
  );
});

test('provider probes each effective identity once, never the ignored static actor', async () => {
  const { requests } = dataPlane();
  const config = { ...settings(), identity: { mode: 'provider' as const } };
  const resolve = vi.fn(async (id: string) => ({ actorId: id[0], assistantId: 'bot' }));
  const run = await mountCheck(config, { memoryIdentity: { resolve } });
  for (const id of ['a1', 'a2', 'b1']) await run.persistence!.create(header(id));
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
  assert.deepEqual(resolve.mock.calls, [['a1'], ['a2'], ['b1']]);
  const probes = requests.filter(
    (r) => r.key === 'Bearer candidate' && r.body?.actor_id && r.path.endsWith('/sessions'),
  );
  assert.deepEqual(
    probes.map((r) => r.body.actor_id),
    ['a', 'b'],
  );
  config.apiKey = 'candidate';
  run.configChanged([['apiKey']]);
  assert.equal(config.authenticationGeneration.get(), 1);
});

test('a provider with no loaded identity only allows a restart', async () => {
  const { requests } = dataPlane();
  const config = { ...settings(), identity: { mode: 'provider' as const } };
  const run = await mountCheck(config, { memoryIdentity: { resolve: async () => undefined } });
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
  assert.equal(requests.length, 1);
  config.apiKey = 'candidate';
  run.configChanged([['apiKey']]);
  assert.equal(config.restartRequired.get(), true);
});

test.each([
  [401, 'accessDenied'],
  [403, 'accessDenied'],
  [404, 'spaceNotFound'],
  [503, 'checkFailed'],
] as const)('list failure %i is sanitized and single-attempt', async (status, error) => {
  const { requests, state } = dataPlane();
  state.listStatus = status;
  const run = await mountCheck(settings());
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { error });
  assert.equal(requests.length, 1);
});

test('every editable schema leaf has an application and validation policy', () => {
  type Node = { dict?: Record<string, Node> };
  const leaves = (schema: Node, path = ''): string[] =>
    schema.dict
      ? Object.entries(schema.dict).flatMap(([name, child]) =>
          leaves(child, path ? path + '.' + name : name),
        )
      : [path];
  const mirrors = [
    'extractionEnvironment',
    'desktopStorageStatus',
    'restartRequired',
    'authenticationGeneration',
  ];
  const editable = leaves(Config as Node).filter((path) => !mirrors.includes(path));
  assert.deepEqual(editable.sort(), Object.keys(SETTING_POLICIES).sort());
});

test('only effective values trigger a change, with environment and provider precedence', () => {
  const initial = { endpoint: 'memory.example', actorId: 'static', apiKey: 'initial' };
  const equivalent = {
    ...initial,
    endpoint: 'https://MEMORY.example:443/',
    apiKeyEnv: 'UNUSED',
    assistantId: ' dsh ',
  };
  const unchanged = { restart: false, credentials: false, storage: false };
  assert.deepEqual(
    changesBetween(resolveConnection(initial, {}), resolveConnection(equivalent, {})),
    unchanged,
  );
  const env = { spaceId: 'configured', actorId: 'fixed' };
  assert.deepEqual(
    changesBetween(
      resolveConnection(initial, env),
      resolveConnection({ ...initial, actorId: 'other', spaceId: 'hidden' }, env),
    ),
    unchanged,
  );
  const provider = { ...initial, 'identity.mode': 'provider' };
  assert.deepEqual(
    changesBetween(
      resolveConnection(provider, {}),
      resolveConnection({ ...provider, actorId: 'ignored' }, {}),
    ),
    unchanged,
  );
  const iam = { ...initial, authType: 'IAM' };
  assert.deepEqual(
    changesBetween(
      resolveConnection(iam, {}),
      resolveConnection({ ...iam, apiKey: 'ignored' }, {}),
    ),
    unchanged,
  );
});

test('list reuses complete session headers, verifies counts and preserves order', async () => {
  const { requests, state } = dataPlane();
  const run = await mountCheck(settings());
  for (const id of ['one', 'two', 'three', 'four', 'five']) {
    const writer = await run.persistence!.create(header(id));
    await writer.close();
  }
  requests.length = 0;
  state.directory = true;
  const list = await run.persistence!.list();
  assert.deepEqual(
    list.map((s) => s.header.id),
    ['one', 'two', 'three', 'four', 'five'],
  );
  assert.equal(requests.length, 6);
  assert.ok(requests.slice(1).every((r) => r.path.endsWith('/messages')));
});

test('a mismatched owner blocks reading the message page with the new credential', async () => {
  const { sessions, requests } = dataPlane();
  const run = await mountCheck(settings());
  const handle = await run.persistence!.create(header('active'));
  sessions.get('active')!.head.actor_id = 'someone-else';
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { error: 'activeDenied' });
  assert.equal(requests.at(-1)!.path, '/v1/core/spaces/one/sessions/active');
  await handle.close();
});

test('an unresolved partial commit blocks rotation without posting the tail', async () => {
  const { sessions, requests, state } = dataPlane();
  const run = await mountCheck(settings());
  const handle = await run.persistence!.create(header('active'));
  state.appendStatus = 403;
  state.committed = true;
  await assert.rejects(handle.append([event(0), event(1)]));
  sessions.get('active')!.rows.pop();
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { error: 'busy' });
  assert.equal(
    requests.filter((r) => r.method === 'POST' && r.path.endsWith('/messages')).length,
    1,
  );
});

test('switching from a literal to a reference keeps per-request rotation and refuses a missing key', async () => {
  const { requests } = dataPlane();
  const config = { ...settings(), apiKeyEnv: 'SAVED' };
  let key = 'resolved';
  const run = await mountCheck(config, {
    credentials: { resolve: async (ref: string) => (ref === 'OTHER' ? { value: key } : undefined) },
  });
  assert.deepEqual(await run.check({ apiKey: '', apiKeyEnv: 'OTHER' }), { ok: true });
  config.apiKey = '';
  config.apiKeyEnv = 'OTHER';
  run.configChanged([['apiKey'], ['apiKeyEnv']]);
  await run.log.journal!.listSessions().next();
  assert.equal(requests.at(-1)!.key, 'Bearer resolved');
  key = 'rotated';
  await run.log.journal!.listSessions().next();
  assert.equal(requests.at(-1)!.key, 'Bearer rotated');
  key = '';
  await assert.rejects(run.log.journal!.listSessions().next(), /No AgentArts memory API key/);
});

test('the real Cordis service keeps active handles across a loader credential commit', async (t) => {
  const { requests } = dataPlane();
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  let check!: (request: Request) => Promise<Response>;
  ctx.provide('connection', {
    fetch: {
      register(route: { path: string; fetch: typeof check }) {
        if (route.path.endsWith('/check')) check = route.fetch;
      },
    },
  });
  ctx.provide('tools', {});
  const config = { ...settings(), memory: { enabled: false } };
  await ctx.plugin({
    name: 'dsh-credential-test',
    apply: (scope: Context) => apply(scope as never, config),
  });
  const service = ctx.get('sessionPersistence') as DshSessionPersistence;
  const handle = await service.create(header('active'));
  await vi.waitFor(() => assert.equal(typeof check, 'function'));
  const response = await check(
    new Request('https://host.example/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'candidate' }),
    }),
  );
  assert.deepEqual(await response.json(), { ok: true });
  config.apiKey = 'candidate';
  ctx.emit('loader/volatile-update' as never, [['apiKey']]);
  assert.equal(config.authenticationGeneration.get(), 1);
  await handle.append([event(0)]);
  assert.equal(requests.at(-1)!.key, 'Bearer candidate');
  await handle.close();
});

test('switching API Key to IAM and back uses each validated credential on the same handle', async () => {
  const { requests } = dataPlane();
  const config = { ...settings(), authType: 'API_KEY' as 'API_KEY' | 'IAM' };
  const run = await mountCheck(config);
  const writer = await run.persistence!.create(header('active'));
  assert.deepEqual(await run.check({ authType: 'IAM' }), { ok: true });
  config.authType = 'IAM';
  run.configChanged([['authType']]);
  await writer.append([event(0)]);
  assert.match(requests.at(-1)!.key, /^V11-HMAC-SHA256 /);
  assert.deepEqual(await run.check({ authType: 'API_KEY' }), { ok: true });
  config.authType = 'API_KEY';
  run.configChanged([['authType']]);
  await writer.append([event(1)]);
  assert.equal(requests.at(-1)!.key, 'Bearer initial');
  assert.equal(config.authenticationGeneration.get(), 2);
  await writer.close();
});

test('concurrent checks and a loader update cannot reuse an unfinished validation', async () => {
  const { requests } = dataPlane();
  let release!: (value: { value: string }) => void;
  const key = new Promise<{ value: string }>((resolve) => {
    release = resolve;
  });
  const resolve = vi.fn(() => key);
  const config = settings();
  const run = await mountCheck(config, { credentials: { resolve } });
  const check = run.check({ apiKey: '', apiKeyEnv: 'OTHER' });
  await vi.waitFor(() => assert.equal(resolve.mock.calls.length, 1));
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { error: 'busy' });
  run.configChanged([['memory', 'enabled']]);
  release({ value: 'other' });
  assert.deepEqual(await check, { error: 'busy' });
  await run.log.journal!.listSessions().next();
  assert.equal(requests.at(-1)!.key, 'Bearer initial');
});

test('a policy-only save makes no cloud request, including when configuration is incomplete', async () => {
  const { requests } = dataPlane();
  for (const spaceId of ['one', '']) {
    const config = { ...settings(), spaceId, extract: { enabled: true } };
    const run = await mountCheck(config);
    config.extract.enabled = false;
    run.configChanged([['extract', 'enabled']]);
    assert.equal(config.restartRequired.get(), false);
    if (spaceId) assert.equal(run.log.journal!.extractEnabled, false);
  }
  assert.equal(requests.length, 0);
});

test('a check that arrives already aborted never starts a stalled lookup', async () => {
  const { requests } = dataPlane();
  // The resolver parks and ignores abort: without the entry guard, the
  // deadline (which only reacts to abort) could never fire and the route
  // would hang on the first host lookup of an already-cancelled request.
  const config = settings();
  const run = await mountCheck(config, {
    credentials: { resolve: vi.fn(() => new Promise(() => {})) },
  });
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await run.check({ apiKey: '', apiKeyEnv: 'OTHER' }, controller.signal), {
    error: 'checkTimeout',
  });
  // The route was never taken: no request left, and the next check answers.
  assert.equal(requests.length, 0);
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
});

test('a stalled check is aborted without a late write or approval', async () => {
  const { requests } = dataPlane();
  // The host credential lookup parks and ignores the abort — the exact
  // unbounded stage a check deadline must cover. It settles only after the
  // route already answered.
  let release!: (value: { value: string }) => void;
  const parked = new Promise<{ value: string }>((resolve) => {
    release = resolve;
  });
  const config = settings();
  const run = await mountCheck(config, {
    credentials: { resolve: vi.fn(() => parked) },
  });
  const controller = new AbortController();
  const probe = run.check({ apiKey: '', apiKeyEnv: 'OTHER' }, controller.signal);
  // Let the check reach the stalled lookup before aborting. (vi.waitFor
  // swallows the abort listener firing here, so use a plain sleep.)
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  assert.deepEqual(await probe, { error: 'checkTimeout' });
  // The parked lookup settles after the deadline; its continuation must not
  // write or mint an approval: the matching save keeps the old credential.
  release({ value: 'late' });
  config.apiKey = '';
  config.apiKeyEnv = 'OTHER';
  run.configChanged([['apiKey'], ['apiKeyEnv']]);
  await run.log.journal!.listSessions().next();
  assert.equal(
    requests.filter((r) => r.method !== 'GET' || !r.path.endsWith('/sessions')).length,
    0,
    'a stalled check writes no probe or append after the deadline',
  );
  assert.equal(config.authenticationGeneration.get(), 0);
});

test('a timeout during the probe still reports a failed cleanup with its id', async () => {
  vi.useFakeTimers();
  try {
    const { requests, state } = dataPlane();
    const config = settings();
    const run = await mountCheck(config);
    const handle = await run.persistence!.create(header('active'));
    // Drive the append's debounce and flush on the fake clock.
    const writing = handle.append([event(0)]);
    await vi.advanceTimersByTimeAsync(20);
    await writing;
    // The probe's cleanup delete parks mid-response (a stage that ignores
    // abort) and then fails: the timeout answer must wait for the cleanup
    // window and report the generated session id, not a bare timeout.
    state.deleteStatus = 503;
    state.parkDelete = true;
    const controller = new AbortController();
    const probe = run.check({ apiKey: 'candidate' }, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    // The route's cleanup watchdog runs on the clock, before the answer.
    type Verdict = { error?: string; sessionId?: string };
    let verdict!: Verdict;
    const answer = probe.then((value) => {
      verdict = value as Verdict;
      return value;
    });
    await vi.advanceTimersByTimeAsync(0);
    // Release the parked delete; its 503 turns the late settle into a
    // cleanup failure carrying the id, still inside the watchdog window.
    state.parkDelete = false;
    for (const release of state.releaseDelete.splice(0)) release();
    await vi.advanceTimersByTimeAsync(CLEANUP_WINDOW);
    verdict = (await answer) as Verdict;
    assert.equal(verdict.error, 'cleanupFailed');
    assert.match(verdict.sessionId as string, /^dsh-check-/);
    assert.equal(
      requests.some(
        (request) =>
          request.method === 'DELETE' && request.path.includes(verdict.sessionId as string),
      ),
      true,
    );
    // The route released after the bounded window: a new check answers.
    state.deleteStatus = 0;
    assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
    await handle.close();
  } finally {
    vi.useRealTimers();
  }
});

test('a remount within one host retains the launch target and accepted credential', async () => {
  const { requests } = dataPlane();
  const config = settings();
  const appReady = { onReady: () => () => {} };
  const run = await mountCheck(config, { appReady });
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
  config.apiKey = 'candidate';
  run.configChanged([['apiKey']]);
  config.spaceId = 'other';
  run.configChanged([['spaceId']]);
  const remount = await mountCheck(config, { appReady });
  await remount.log.journal!.listSessions().next();
  assert.match(requests.at(-1)!.path, /spaces\/one/);
  assert.equal(requests.at(-1)!.key, 'Bearer candidate');
  assert.equal(config.restartRequired.get(), true);
});

test('unverified, expired and mismatched approvals cannot change the running credential', async () => {
  const { requests } = dataPlane();
  const config = settings();
  const run = await mountCheck(config);
  config.apiKey = 'unverified';
  run.configChanged([['apiKey']]);
  assert.equal(config.restartRequired.get(), true);
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
  const later = Date.now() + 31000;
  vi.spyOn(Date, 'now').mockReturnValue(later);
  config.apiKey = 'candidate';
  run.configChanged([['apiKey']]);
  await run.log.journal!.listSessions().next();
  assert.equal(requests.at(-1)!.key, 'Bearer initial');
  assert.equal(config.authenticationGeneration.get(), 0);
});

test('a deferred seed cannot be moved to another credential before completion', async () => {
  const { requests } = dataPlane();
  const run = await mountCheck(settings());
  const seed = { ...header('seed'), isSeeded: true };
  const handle = await run.persistence!.create(seed);
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { error: 'busy' });
  await handle.close();
  assert.equal(requests.at(-1)!.key, 'Bearer initial');
  assert.equal(requests.at(-1)!.method, 'DELETE');
});

const hit = (content: string) =>
  Response.json({
    records: [{ record: { id: 'result', content, strategy_type: 'semantic' }, score: 0.9 }],
  });

test('a credential commit invalidates the old recall cache and tool cooldown together', async () => {
  const { state, requests } = dataPlane();
  let parked = false;
  state.search = async (key) =>
    parked && key === 'Bearer initial'
      ? Response.json({}, { status: 429, headers: { 'retry-after': '60' } })
      : hit(key === 'Bearer initial' ? 'first result' : 'rotated result');
  const config = { ...settings(), memory: { recall: { mode: 'auto', preferenceTokenBudget: 0 } } };
  const run = await mountCheck(config);
  const hook = run.log.listeners[0]!.handler;
  const decision = { kind: 'enter', messages: [userMessage('same repeated query')] };
  const recall = async () =>
    (await hook({ step: 1, agent: {} }, async () => decision)).messages[0].content[0].text;
  assert.match(await recall(), /first result/);
  assert.match(await recall(), /first result/);
  assert.equal(requests.length, 1);
  parked = true;
  const search = () => run.log.tools[0]!.execute({ query: 'another query' }, undefined);
  await assert.rejects(search(), { code: 'rate_limited' });
  await assert.rejects(search(), /paused briefly/);
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
  config.apiKey = 'candidate';
  run.configChanged([['apiKey']]);
  assert.match(await recall(), /rotated result/);
  assert.match(JSON.stringify(await search()), /rotated result/);
});

test('late recall and explicit results cannot leak across a credential commit', async () => {
  const { state, requests } = dataPlane();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  state.search = async () => {
    await gate;
    return hit('stale data');
  };
  const config = { ...settings(), memory: { recall: { mode: 'auto', preferenceTokenBudget: 0 } } };
  const run = await mountCheck(config);
  const decision = { kind: 'enter', messages: [userMessage('same repeated query')] };
  const recall = run.log.listeners[0]!.handler({ step: 1, agent: {} }, async () => decision);
  const tool = run.log.tools[0]!.execute({ query: 'another query' }, undefined);
  await vi.waitFor(() => assert.equal(requests.length, 2));
  assert.deepEqual(await run.check({ apiKey: 'candidate' }), { ok: true });
  config.apiKey = 'candidate';
  run.configChanged([['apiKey']]);
  release();
  await assert.rejects(tool, { code: 'conflict' });
  assert.deepEqual(await recall, decision);
});
