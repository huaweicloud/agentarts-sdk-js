import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import {
  fetchHostRoute,
  readPersistenceStatus,
} from '../../../../packages/dsh-agentarts-memory/src/client/host-route.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('fetchHostRoute resolves relative to the document base and enforces same-origin rules', async () => {
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/profile/' });
  const send = vi.fn(async () => new Response('ok', { status: 200 }));
  vi.stubGlobal('fetch', send);
  const signal = new AbortController().signal;
  const params = new URLSearchParams([
    ['sessionId', 's 1'],
    ['turn', '2'],
  ]);
  const response = await fetchHostRoute(
    '/api/dsh-agentarts-memory/recall-progress',
    {
      method: 'POST',
      headers: { 'x-test': '1' },
      body: '{}',
      signal,
      redirect: 'follow',
      mode: 'cors',
    },
    params,
  );
  assert.equal(response.status, 200);
  assert.equal(send.mock.calls.length, 1);
  const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit];
  assert.equal(
    url,
    'https://dsh.example/profile/api/dsh-agentarts-memory/recall-progress?sessionId=s+1&turn=2',
  );
  assert.equal(init.method, 'POST');
  assert.deepEqual(init.headers, { 'x-test': '1' });
  assert.equal(init.body, '{}');
  assert.equal(init.signal, signal);
  // Caller-provided redirect/mode cannot weaken the same-origin contract.
  assert.equal(init.redirect, 'error');
  assert.equal(init.mode, 'same-origin');
});

test('fetchHostRoute prefers the shell transport fetch and keeps its error unchanged', async () => {
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  const failure = new TypeError('transport down');
  const transport = vi.fn(async () => {
    throw failure;
  });
  const fallback = vi.fn();
  vi.stubGlobal('__DSH_TRANSPORT__', { fetch: transport });
  vi.stubGlobal('fetch', fallback);
  await assert.rejects(
    fetchHostRoute('/api/dsh-agentarts-memory/check', { method: 'POST' }),
    (thrown: unknown) => thrown === failure,
  );
  assert.equal(transport.mock.calls.length, 1);
  assert.equal(fallback.mock.calls.length, 0);
});

test('readPersistenceStatus distinguishes absent, pending and whitelisted ready answers', async () => {
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  const respond = (response: Response) => vi.stubGlobal('fetch', vi.fn(async () => response));
  const signal = new AbortController().signal;

  respond(new Response(null, { status: 404 }));
  assert.deepEqual(await readPersistenceStatus(signal), { state: 'absent' });

  respond(new Response('unavailable', { status: 503 }));
  assert.deepEqual(await readPersistenceStatus(signal), { state: 'pending' });

  respond(new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }));
  assert.deepEqual(await readPersistenceStatus(signal), { state: 'pending' });

  respond(Response.json({ ready: false }));
  assert.deepEqual(await readPersistenceStatus(signal), { state: 'pending' });

  respond(Response.json({ ready: true, list: 'auth', create: 'rate-limit', raw: 'never shown' }));
  assert.deepEqual(await readPersistenceStatus(signal), {
    state: 'ready',
    faults: { list: 'auth', create: 'rate-limit' },
  });

  respond(Response.json({ ready: true, list: 'raw upstream detail', create: 7 }));
  assert.deepEqual(await readPersistenceStatus(signal), { state: 'ready', faults: {} });

  respond(Response.json({ ready: true }));
  assert.deepEqual(await readPersistenceStatus(signal), { state: 'ready', faults: {} });
});

test('readPersistenceStatus rejects transport failures for the caller to map', async () => {
  vi.stubGlobal('document', { baseURI: 'https://dsh.example/' });
  const failure = new TypeError('network down');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw failure;
    }),
  );
  await assert.rejects(
    readPersistenceStatus(new AbortController().signal),
    (thrown: unknown) => thrown === failure,
  );
});
