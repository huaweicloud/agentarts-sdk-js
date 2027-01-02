import { test } from 'vitest';
import { StorageHealth } from '../../../../packages/dsh-agentarts-memory/src/shared/storage-health.js';
import assert from 'node:assert/strict';
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';

import { Config, apply } from '../../../../packages/dsh-agentarts-memory/src/index.js';
import {
  AgentArtsMemoryClient,
  MemoryNamespaceSwitchError,
} from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';
import { CredentialProvider } from '../../../../packages/dsh-agentarts-memory/src/shared/credential-provider.js';
import type { SessionJournal } from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import { pluginSource } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-source.js';

function metadata(expiresAt: number, token = 'fixture-token') {
  return {
    access: 'fixture-ak',
    secret: 'fixture-sk',
    securitytoken: token,
    expires_at: new Date(expiresAt).toISOString(),
  };
}

test('the API-key credential reference resolves per request', async () => {
  // A missing key no longer fails construction: the pending state in apply()
  // owns that diagnosis; the request fails instead when nothing holds a key.
  let current: string | undefined;
  const provider = new CredentialProvider({ resolveApiKey: () => current });
  await assert.rejects(provider.getCredentials(), /No AgentArts memory API key/);

  // Rotation reaches the very next request — no restart, no caching.
  current = 'stub-key';
  assert.equal((await provider.getCredentials()).apiKey, 'stub-key');
  current = '{{SECRET_uoc9mu2h}}';
  assert.equal((await provider.getCredentials()).apiKey, '{{SECRET_uoc9mu2h}}');

  // A literal key always wins over the reference.
  const literal = new CredentialProvider({
    apiKey: '{{SECRET_ojpwxb5h}}',
    resolveApiKey: () => '{{SECRET_uoc9mu2h}}',
  });
  assert.equal((await literal.getCredentials()).apiKey, '{{SECRET_ojpwxb5h}}');

  // No key source at all is still a request-time failure with guidance.
  const none = new CredentialProvider({});
  await assert.rejects(none.getCredentials(), /No AgentArts memory API key/);
});

test('concurrent requests share metadata refresh and cancellation only stops one waiter', async () => {
  let respond!: (response: Response) => void;
  const firstResponse = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  let now = Date.UTC(2026, 11, 11);
  let requests = 0;
  const provider = new CredentialProvider({
    authType: 'IAM',
    now: () => now,
    fetchMetadata(url: string, options?: RequestInit) {
      assert.equal(url, 'http://169.254.169.254/v1/metadata/securitykey');
      assert.equal(options?.redirect, 'error');
      requests++;
      if (requests === 1) return firstResponse;
      return Promise.resolve(Response.json(metadata(now + 300_000, 'refreshed-token')));
    },
  });
  const cancel = new AbortController();
  const first = provider.getCredentials(cancel.signal);
  const second = provider.getCredentials();
  cancel.abort(new Error('request cancelled'));
  await assert.rejects(first, /request cancelled/);
  respond(Response.json(metadata(now + 300_000)));
  assert.equal((await second).securityToken, 'fixture-token');
  assert.equal(requests, 1);

  now += 239_999;
  assert.equal((await provider.getCredentials()).securityToken, 'fixture-token');
  now++;
  const refreshed = await Promise.all([provider.getCredentials(), provider.getCredentials()]);
  assert.deepEqual(
    refreshed.map((credential) => credential.securityToken),
    ['refreshed-token', 'refreshed-token'],
  );
  assert.equal(requests, 2);
});

test('IAM rejects invalid metadata and retries without using configured keys', async () => {
  const now = Date.UTC(2026, 11, 11);
  const responses = [
    new Response(null, { status: 503 }),
    new Response('invalid-json-fixture'),
    Response.json(metadata(now + 300_000, '')),
    Response.json(metadata(now)),
    Response.json(metadata(now + 300_000)),
  ];
  const provider = new CredentialProvider({
    authType: 'IAM',
    apiKey: 'fixture-api-key',
    now: () => now,
    fetchMetadata: async () => responses.shift()!,
  });
  await assert.rejects(provider.getCredentials(), /metadata request failed with HTTP 503/);
  await assert.rejects(provider.getCredentials(), /invalid credential JSON/);
  await assert.rejects(provider.getCredentials(), /incomplete or expired/);
  await assert.rejects(provider.getCredentials(), /incomplete or expired/);
  assert.equal((await provider.getCredentials()).securityToken, 'fixture-token');
});

test('history pins the resolved credential and Space across requests', async (t) => {
  const dispatcher = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  t.onTestFinished(async () => {
    setGlobalDispatcher(dispatcher);
    await mock.close();
  });

  const endpoint = new URL('https://memory.example');
  let apiKey = 'history-key';
  let space = 'original';
  const client = new AgentArtsMemoryClient(
    endpoint, () => space, new CredentialProvider({ resolveApiKey: () => apiKey }),
  );
  const signal = AbortSignal.timeout(2_000);
  const connection = await client.captureReadConnection(signal);
  mock.get(endpoint.origin).intercept({
    method: 'POST',
    path: '/v1/core/spaces/original/memories/search',
    headers: { authorization: 'Bearer history-key' },
  }).reply(200, { results: [] });
  await client.searchMemories({ strategy_type: 'summary' }, signal, connection);
  mock.assertNoPendingInterceptors();

  apiKey = 'rotated-key';
  await assert.rejects(client.getSession('prior', signal, connection), MemoryNamespaceSwitchError);
  await assert.rejects(client.confirmReadConnection(connection, signal), MemoryNamespaceSwitchError);
  assert.equal(client.authenticationGeneration, 0);
  apiKey = 'history-key';
  space = 'switched';
  await assert.rejects(client.getSession('prior', signal, connection), MemoryNamespaceSwitchError);
});

test('history discards a read when the IAM runtime token refreshes', async () => {
  let now = Date.UTC(2026, 11, 11);
  let token = 'initial-token';
  const client = new AgentArtsMemoryClient(
    new URL('https://memory.example'),
    'fixture-space',
    new CredentialProvider({
      authType: 'IAM',
      now: () => now,
      fetchMetadata: async () => Response.json(metadata(now + 300_000, token)),
    }),
  );
  const signal = AbortSignal.timeout(2_000);
  const connection = await client.captureReadConnection(signal);
  await client.confirmReadConnection(connection, signal);
  now += 240_000;
  token = 'refreshed-token';
  await assert.rejects(client.confirmReadConnection(connection, signal), MemoryNamespaceSwitchError);
  const refreshed = await client.captureReadConnection(signal);
  await client.confirmReadConnection(refreshed, signal);
});

test('plugin defaults to Bearer and signs IAM requests with the metadata token', async (t) => {
  const dispatcher = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  t.onTestFinished(async () => {
    setGlobalDispatcher(dispatcher);
    await mock.close();
  });

  const origin = 'https://memory.example';
  const env = {
    AGENTARTS_MEMORY_DATA_ENDPOINT: '',
    AGENTARTS_MEMORY_SPACE_ID: 'fixture-space',
    HUAWEICLOUD_SDK_REGION: 'cn-north-4',
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.onTestFinished(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const memory = mock.get(origin);
  const endpoint = {
    method: 'GET',
    path: '/v1/core/spaces/fixture-space/sessions?limit=100&offset=0',
  };
  const json = { headers: { 'content-type': 'application/json' } };
  let journal: SessionJournal | undefined;
  let persistence: ((header: unknown) => Promise<{ session: { id: string } }>) | undefined;
  const context = {
    effect(run: () => unknown) {
      const dispose = run();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    // The memory features mount with the shared transport; a no-op tool
    // registry keeps this test focused on the persistence auth flow.
    tools: { register: () => () => {} },
    plugin(service: any, registeredJournal: SessionJournal) {
      journal = registeredJournal;
      persistence = service.prototype.create.bind({
        journal,
        // The create path reads its sanitized-health seats through this
        // receiver; the real class initializes them in its constructor.
        health: new StorageHealth(),
        openWriter: (_id: string, create: () => unknown) => create(),
      });
    },
  };

  // authType is volatile, so the resolved schema hands back a live reference.
  const resolvedAuthType = (Config({}) as { authType: { get(): string } | string }).authType;
  assert.equal(typeof resolvedAuthType === 'object' ? resolvedAuthType.get() : resolvedAuthType, 'API_KEY');
  assert.throws(() => Config({ authType: 'invalid' } as never));
  memory
    .intercept({ ...endpoint, headers: { authorization: 'Bearer fixture-api-key' } })
    .reply(200, { items: [] }, json);
  await apply(
    context as never,
    Config({ endpoint: 'memory.example', apiKey: 'fixture-api-key' }) as never,
  );
  assert.equal(journal!.storageNamespace, origin + '/v1/core/spaces/fixture-space');
  assert.equal((await journal!.listSessions().next()).done, true);
  mock.assertNoPendingInterceptors();

  mock
    .get('http://169.254.169.254')
    .intercept({ method: 'GET', path: '/v1/metadata/securitykey' })
    .reply(200, metadata(Date.now() + 300_000), json);
  const iamHeaders = {
    authorization:
      /^V11-HMAC-SHA256 Credential=fixture-ak\/\d{8}\/cn-north-4\/apic, SignedHeaders=.*x-security-token, Signature=[0-9a-f]{64}$/,
    'x-security-token': 'fixture-token',
    'x-sdk-content-sha256': 'UNSIGNED-PAYLOAD',
  };
  const header = {
    id: 'fixture-session',
    version: SESSION_FORMAT_VERSION,
    createdAt: Date.now(),
    isSeeded: false,
  };
  const session = {
    id: header.id,
    meta: {
      harness: {
        format: 'dsh/v1',
        source: { plugin: pluginSource, host: { version: null } },
        header,
        inherited_event_count: 0,
        initial_event_count: 0,
        storage: 'messages/v1',
      },
    },
  };
  memory.intercept({ ...endpoint, headers: iamHeaders }).reply(200, { items: [] }, json);
  // The session creation body carries the platform identity (actor/assistant)
  // the plugin now stamps on both layers.
  memory
    .intercept({
      method: 'POST',
      path: '/v1/core/spaces/fixture-space/sessions',
      headers: iamHeaders,
      body: JSON.stringify({ ...session, actor_id: 'dsh-user', assistant_id: 'dsh' }),
    })
    .reply(201, { ...session, actor_id: 'dsh-user', assistant_id: 'dsh' }, json);
  process.env.AGENTARTS_MEMORY_DATA_ENDPOINT = origin;
  await apply(
    context as never,
    Config({
      endpoint: 'https://unused.example',
      authType: 'IAM',
      apiKey: 'fixture-api-key',
    }) as never,
  );
  assert.equal((await journal!.listSessions().next()).done, true);
  assert.equal((await persistence!(header)).session.id, session.id);
  mock.assertNoPendingInterceptors();
});
