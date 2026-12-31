import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mountPersistence } from './mount.js';
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  type SessionEvent,
  type SessionHeader,
} from '@deepseek-ai/dsh-session';
import { HarnessError } from '@deepseek-ai/dsh-llm';
import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
} from '@deepseek-ai/dsh-session-persistence';
import { SessionStoreError } from '../../../../packages/dsh-agentarts-memory/src/shared/session-store-error.js';
import { unavailable } from './append-fixture.js';
import {
  MemoryNamespaceSwitchError,
  type PinnedConnection,
} from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';

// Host-owned sanitized storage health (PR #59 follow-up): the persistence
// service keeps one fault slot per operation kind — directory listing and
// session creation — latched only from definite upstream failures and cleared
// by a successful equivalent operation or an effective authentication change.
// The fallback list contract (a failed listing returns the partial or empty
// result instead of throwing) is preserved: the fault is recorded, never
// re-raised.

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

const upstream = (status: number, kind: SessionStoreError['kind'] = 'request_failed') =>
  new SessionStoreError(kind, 'account is unavailable and other private detail', { status });

const connection = (generation: number): PinnedConnection => ({
  target: { endpoint: new URL('https://memory.example'), space: 'one' },
  authentication: [String(generation)],
});

/** One store whose listing and session head probes fail on demand. */
function failingStore() {
  const sessions = new Map<string, Record<string, unknown>>();
  const state = {
    listStatus: 0,
    headStatus: 0,
    createStatus: 0,
  };
  const store = {
    state,
    storageNamespace: 'https://memory.example/v1/core/spaces/one',
    captureConnection: () => connection(0),
    async listSessions() {
      if (state.listStatus) throw upstream(state.listStatus);
      return { items: [...sessions.values()] };
    },
    async createSession(body: Record<string, unknown>) {
      if (state.createStatus) throw upstream(state.createStatus);
      sessions.set(String(body.id), body);
      return body;
    },
    async getSession(id: string) {
      if (state.headStatus) throw upstream(state.headStatus);
      const found = sessions.get(id);
      if (!found) throw new SessionStoreError('not_found', 'missing', { status: 404 });
      return found;
    },
    async listMessages() {
      return { items: [], total: 0, offset: 0 };
    },
    async appendMessages(_id: string, body: Record<string, unknown>) {
      return { count: (body.messages as unknown[]).length, messages: body.messages };
    },
    async deleteSession(id: string) {
      sessions.delete(id);
    },
    async getMessage() {
      throw new SessionStoreError('not_found', 'missing', { status: 404 });
    },
  };
  return store;
}

test('a failing directory listing latches a sanitized fault and still returns []', async (t) => {
  const store = failingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  store.state.listStatus = 401;
  assert.deepEqual(await persistence.list(), []);
  assert.deepEqual(persistence.health.report(0), { list: 'auth' });
});

test('a healthy empty listing latches nothing', async (t) => {
  const store = failingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  assert.deepEqual(await persistence.list(), []);
  assert.deepEqual(persistence.health.report(0), {});
});

test('a partial fan-out failure latches the same fault as a first-page failure', async (t) => {
  const store = failingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  // Five sessions: the first collect() batch of four succeeds, the per-session
  // count probe of the fifth fails — a partial directory.
  for (const id of ['one', 'two', 'three', 'four', 'five']) {
    await persistence.create(header(id));
  }
  const listMessages = store.listMessages.bind(store);
  let probes = 0;
  store.listMessages = async (...args: Parameters<typeof listMessages>) => {
    probes += 1;
    if (probes === 5) throw upstream(403);
    return listMessages(...args);
  };
  const listed = await persistence.list();
  // The fallback contract: the partial result is returned, not thrown.
  assert.deepEqual(
    listed.map((entry) => entry.header.id),
    ['one', 'two', 'three', 'four'],
  );
  assert.deepEqual(persistence.health.report(0), { list: 'auth' });
});

test('a recovered listing clears the list fault without touching a create fault', async (t) => {
  const store = failingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  store.state.listStatus = 503;
  store.state.createStatus = 503;
  await persistence.list();
  await assert.rejects(persistence.create(header('blocked')));
  assert.deepEqual(persistence.health.report(0), { list: 'unavailable', create: 'unavailable' });
  store.state.listStatus = 0;
  await persistence.list();
  // A successful list clears only its own kind: a failed write stays visible.
  assert.deepEqual(persistence.health.report(0), { create: 'unavailable' });
});

test('a successful create clears the create fault', async (t) => {
  const store = failingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  store.state.createStatus = 429;
  await assert.rejects(persistence.create(header('first')));
  assert.deepEqual(persistence.health.report(0), { create: 'rate-limit' });
  store.state.createStatus = 0;
  const handle = await persistence.create(header('second'));
  await handle.close();
  assert.deepEqual(persistence.health.report(0), {});
});

test('cancellation and namespace switches never latch a fault', async (t) => {
  const store = failingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  // A mid-listing connection switch: the journal's generator throws the
  // switch error, which the fallback path treats as an empty result, not a
  // storage fault.
  const listSessions = store.listSessions.bind(store);
  store.listSessions = async () => {
    store.listSessions = listSessions;
    throw new MemoryNamespaceSwitchError();
  };
  assert.deepEqual(await persistence.list(), []);
  assert.deepEqual(persistence.health.report(0), {});
  // An aborted listing: the journal's signal checks rethrow to the host —
  // an empty first page still passes the per-request abort check.
  const controller = new AbortController();
  controller.abort();
  const listSessions2 = store.listSessions.bind(store);
  store.listSessions = async (options?: { signal?: AbortSignal }) => {
    options?.signal?.throwIfAborted();
    return listSessions2();
  };
  await assert.rejects(persistence.list({ signal: controller.signal }));
  assert.deepEqual(persistence.health.report(0), {});
  // Local create refusals are not upstream faults either.
  await persistence.create(header('taken'));
  await assert.rejects(persistence.create(header('taken')));
  assert.deepEqual(persistence.health.report(0), {});
});

test('an effective authentication change drops both kinds', async (t) => {
  const store = failingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  store.state.listStatus = 401;
  store.state.createStatus = 401;
  await persistence.list();
  await assert.rejects(persistence.create(header('blocked')));
  assert.deepEqual(persistence.health.report(0), { list: 'auth', create: 'auth' });
  // The new generation reports a clean slate; the old generation still sees
  // its faults until they are re-observed (a late report cannot).
  assert.deepEqual(persistence.health.report(1), {});
});

test('a late outdated operation cannot clobber a fresher outcome', async (t) => {
  const store = failingStore();
  let generation = 0;
  store.captureConnection = () => connection(generation);
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  // A listing from generation 0 parks; the credentials rotate to generation 1,
  // a fresh listing succeeds; the late failure then arrives and must not
  // latch a fault the live generation would show.
  let release!: () => void;
  const parked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const listSessions = store.listSessions.bind(store);
  store.listSessions = async () => {
    store.listSessions = listSessions;
    await parked;
    throw upstream(503);
  };
  const late = persistence.list();
  await new Promise((resolve) => setTimeout(resolve, 20));
  generation = 1;
  release();
  await late;
  await persistence.list();
  assert.deepEqual(persistence.health.report(1), {});
});

test('local and contract failures never classify', async (t) => {
  const store = failingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  await persistence.list();
  // The not_found entry here is the create-side view (a session or fork
  // parent that does not exist): a local refusal. The listing's own 404 —
  // the directory route itself — is covered by the test below.
  const local = [
    new SessionStoreError('conflict', 'position', { status: 409 }),
    new SessionStoreError('not_found', 'missing', { status: 404 }),
    new SessionStoreError('already_exists', 'exists', { status: 409, code: 'AgentArts.01020101' }),
    new SessionStoreError('queue_full', 'full'),
    new Error('harness validation failed'),
  ];
  for (const error of local) {
    persistence.health.observe('create', error, connection(0), persistence.health.begin('create'));
  }
  assert.deepEqual(persistence.health.report(0), {});
});

test('a directory listing 404 latches unavailable, not an empty library', async (t) => {
  const store = failingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  // GET /sessions itself answered 404: the configured Space or route does
  // not exist. Shown as an empty list it would look like a healthy empty
  // library; the sidebar must say the directory is unavailable.
  store.listSessions = async () => {
    throw new SessionStoreError('not_found', 'space or route not found', { status: 404 });
  };
  assert.deepEqual(await persistence.list(), []);
  assert.deepEqual(persistence.health.report(0), { list: 'unavailable' });
});

// Host-facing create refusals (the toast DSH shows from
// api/session-controller rejectCreation): a store failure the host cannot map
// to a typed persistence error must surface one fixed, leak-free message —
// never the upstream text or a credential-resolver diagnostic — while the
// sidebar classification and the retry semantics for the typed contract
// errors stay untouched.

test('a create whose collection route answers 404 latches the create fault', async (t) => {
  const store = failingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  store.createSession = async () => {
    throw new SessionStoreError('request_failed', 'HTTP 404', { status: 404 });
  };
  await assert.rejects(
    persistence.create(header('orphaned')),
    (error: unknown) => {
      assert.ok(error instanceof HarnessError);
      assert.equal((error as { code?: string }).code, 'SESSION_CREATE_UNAVAILABLE');
      return true;
    },
  );
  assert.deepEqual(persistence.health.report(0), { create: 'unavailable' });
});

test('a rejected create reports the fixed sanitized message, not the store text', async (t) => {
  const store = failingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  for (const [status, code] of [
    [401, 'auth'],
    [429, 'rate-limit'],
    [503, 'unavailable'],
  ] as const) {
    store.state.createStatus = status;
    await assert.rejects(
      persistence.create(header('blocked-' + status)),
      (error: unknown) => {
        assert.ok(error instanceof HarnessError, 'a typed host refusal');
        assert.equal((error as { code?: string }).code, 'SESSION_CREATE_UNAVAILABLE');
        assert.match((error as Error).message, /Could not create the AgentArts session/);
        // Neither the upstream message text nor the upstream detail is carried:
        // the fixture's private wording never appears.
        assert.doesNotMatch((error as Error).message, /account is unavailable/);
        return true;
      },
    );
    // The status is not lost for the sidebar: classification ran on the
    // original error before the wrap.
    assert.deepEqual(persistence.health.report(0), { create: code });
  }
});

test('typed create contract errors and resolver failures keep their host shapes', async (t) => {
  const store = failingStore();
  const { persistence, dispose } = await mountPersistence(store);
  t.onTestFinished(dispose);
  // The store answers already_exists for the child id: createSession's
  // already_exists maps to the host's typed SessionAlreadyExistsError — the
  // official class the sanitizer must keep, never the raw store text.
  const create = store.createSession;
  store.createSession = async () => {
    throw new SessionStoreError('already_exists', 'session exists', {
      status: 409,
      code: 'AgentArts.01020101',
    });
  };
  await assert.rejects(persistence.create(header('taken')), SessionAlreadyExistsError);
  // A write create on an id this process already owns hits the local
  // ownership guard — SessionAlreadyOwnedError is thrown before any store
  // call and never routed through the sanitizer.
  store.createSession = create;
  const owned = await persistence.create(header('mine'));
  t.onTestFinished(() => owned.close());
  await assert.rejects(
    persistence.create(header('mine')),
    (error: unknown) =>
      error instanceof SessionAlreadyOwnedError && error.sessionId === 'mine',
  );
  // A plain Error raised by a credential resolver (or any other non-store
  // failure the host cannot classify) is also replaced with the fixed
  // refusal: passing it through would let the resolver's private diagnostic
  // reach the host toast verbatim.
  const foreign = new Error('resolver diagnostic with private detail');
  store.createSession = async () => {
    throw foreign;
  };
  await assert.rejects(persistence.create(header('foreign')), (error: unknown) => {
    assert.ok(error instanceof HarnessError, 'the raw resolver Error is not passed through');
    assert.equal((error as { code?: string }).code, 'SESSION_CREATE_UNAVAILABLE');
    assert.doesNotMatch((error as Error).message, /resolver diagnostic/);
    return true;
  });
  // A foreign error that merely carries the MEMORY_CONNECTION_CHANGED code
  // (the plain code twin stores and tests raise) is not passed through raw:
  // it is mapped to the fixed message under the same routable code.
  const twin = new SessionStoreError('request_failed', 'twin private detail', {
    code: 'MEMORY_CONNECTION_CHANGED',
  });
  store.createSession = async () => {
    throw twin;
  };
  await assert.rejects(persistence.create(header('twin')), (error: unknown) => {
    assert.ok(error instanceof HarnessError, 'the plain code twin is not passed through');
    assert.equal((error as { code?: string }).code, 'MEMORY_CONNECTION_CHANGED');
    assert.doesNotMatch((error as Error).message, /twin private detail/);
    return true;
  });
  // The real class keeps its identity: the connection-switch refusal is an
  // operator action the host needs semantically.
  store.createSession = async () => {
    throw new MemoryNamespaceSwitchError();
  };
  await assert.rejects(persistence.create(header('switched')), (error: unknown) => {
    assert.ok(error instanceof MemoryNamespaceSwitchError, 'the real switch error keeps its class');
    return true;
  });
  // The raw resolver failure also never latches a sidebar fault (classification
  // saw the original, non-store error, and found no definite fault to latch).
  assert.deepEqual(persistence.health.report(0), {});
});
