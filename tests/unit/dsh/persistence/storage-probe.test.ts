import assert from 'node:assert/strict';
import { test, vi } from 'vitest';
import {
  probeStorage,
  ProbeCleanupError,
} from '../../../../packages/dsh-agentarts-memory/src/storage-probe.js';
import {
  AgentArtsMemoryClient,
  type RequestBody,
} from '../../../../packages/dsh-agentarts-memory/src/shared/agentarts-memory-client.js';
import type { MessageRow } from '../../../../packages/dsh-agentarts-memory/src/shared/message-parts.js';
import { SessionStoreError } from '../../../../packages/dsh-agentarts-memory/src/shared/session-store-error.js';

const identity = { actorId: 'actor-1', assistantId: 'asst-7' };

function fixture() {
  const client = new AgentArtsMemoryClient(new URL('https://memory.example'), 'space', {
    getCredentials: async () => {
      throw new Error('Unexpected HTTP request');
    },
  });
  const controller = new AbortController();
  const create = vi.spyOn(client, 'createSession').mockImplementation(async (body) => body);
  const session = (): RequestBody => create.mock.calls[0]![0];
  const get = vi.spyOn(client, 'getSession').mockImplementation(async () => session());
  const append = vi.spyOn(client, 'appendMessages').mockImplementation(async (_, body) => {
    const messages = (body.messages as MessageRow[]).map((row) => ({ ...row, seq: 1 }));
    return { count: messages.length, messages };
  });
  const read = vi.spyOn(client, 'listMessages').mockImplementation(async () => {
    const { messages } = await append.mock.results[0]!.value;
    return { items: messages, total: messages.length, offset: 0 };
  });
  const remove = vi.spyOn(client, 'deleteSession').mockResolvedValue();
  const run = () => probeStorage(client, identity, controller.signal);
  return { run, session, controller, create, get, append, read, remove };
}

test('a probe uses one unlisted, non-extractable test message and removes its own session once', async () => {
  const { run, session, append, read, remove } = fixture();
  await run();
  const { id, meta, actor_id, assistant_id, enable_session_auth } = session();
  assert.match(String(id), /^dsh-check-/);
  assert.equal(enable_session_auth, undefined);
  assert.equal(actor_id, identity.actorId);
  assert.equal(assistant_id, identity.assistantId);
  const { harness, probe } = meta as {
    harness?: unknown;
    probe: { nonce: string; session: string };
  };
  assert.equal(harness, undefined);
  assert.equal(probe.session, id);
  assert.notEqual(probe.nonce, id);
  const [target, body] = append.mock.calls[0]!;
  assert.equal(target, id);
  assert.equal(body.prev_seq, 0);
  const rows = body.messages as MessageRow[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, 'hmsg-0');
  assert.equal(rows[0]!.role, 'user');
  assert.equal(rows[0]!.skip_extract, true);
  assert.deepEqual(rows[0]!.parts[0], { type: 'text', text: 'AgentArts storage probe' });
  assert.equal(read.mock.calls[0]![0], id);
  assert.deepEqual(
    remove.mock.calls.map(([target]) => target),
    [id],
  );
});

test('partial create requires reading the full owner before writing', async () => {
  const { run, create, get, append } = fixture();
  create.mockImplementation(async ({ id }) => ({ id }));
  await run();
  assert.ok(get.mock.invocationCallOrder[0]! < append.mock.invocationCallOrder[0]!);
});

test('a conflicting create response blocks writing even if the stored nonce permits cleanup', async () => {
  const { run, create, append, remove } = fixture();
  create.mockImplementation(async (body) => ({ ...body, actor_id: 'other' }));
  await assert.rejects(run(), /not the probe's own/);
  assert.equal(append.mock.calls.length, 0);
  assert.equal(remove.mock.calls.length, 1);
});

test.each(['owned', 'foreign', 'unmarked'])('ambiguous creation with %s metadata', async (kind) => {
  const { run, create, get, remove, session } = fixture();
  const lost = new SessionStoreError('request_failed', 'lost reply', { status: 502 });
  create.mockRejectedValue(lost);
  if (kind === 'foreign') get.mockResolvedValue({ meta: { probe: { nonce: 'other' } } });
  if (kind === 'unmarked') get.mockResolvedValue({ meta: {} });
  await assert.rejects(run(), (error) =>
    kind === 'unmarked'
      ? error instanceof ProbeCleanupError && error.sessionId === session().id
      : error === lost,
  );
  assert.equal(remove.mock.calls.length, kind === 'owned' ? 1 : 0);
});

test.each(['append', 'receipt', 'read-back'])('a failed %s still cleans up', async (phase) => {
  const { run, append, read, remove } = fixture();
  if (phase === 'append') append.mockRejectedValue(new Error('denied'));
  if (phase === 'receipt') append.mockResolvedValue({ count: 0, messages: [] });
  if (phase === 'read-back')
    read.mockResolvedValue({ offset: 0, total: 1, items: [{ seq: 1, skip_extract: false }] });
  await assert.rejects(run(), /denied|receipt|read-back/);
  assert.equal(remove.mock.calls.length, 1);
});

test('failed deletion reports the generated session id', async () => {
  const { run, session, remove } = fixture();
  remove.mockRejectedValue(new Error('unavailable'));
  await assert.rejects(
    run(),
    (error) => error instanceof ProbeCleanupError && error.sessionId === session().id,
  );
});

test('a create timeout permits an independent lookup to confirm absence', async () => {
  const { run, controller, create, get, remove } = fixture();
  create.mockImplementation(async (_, __, signal) => {
    controller.abort();
    signal!.throwIfAborted();
  });
  get.mockRejectedValue(
    new SessionStoreError('not_found', 'missing', { code: 'AgentArts.01020005' }),
  );
  await assert.rejects(run(), { name: 'AbortError' });
  assert.equal(get.mock.calls[0]![1]!.aborted, false);
  assert.equal(remove.mock.calls.length, 0);
});

test('cancelling after creation does not cancel cleanup', async () => {
  const { run, controller, append, remove } = fixture();
  append.mockImplementation(async (_, __, ___, ____, signal) => {
    controller.abort();
    signal!.throwIfAborted();
  });
  await assert.rejects(run(), { name: 'AbortError' });
  assert.equal(remove.mock.calls[0]![2]!.aborted, false);
});

test('a refused create is not followed by a read or delete', async () => {
  const { run, create, get, remove } = fixture();
  create.mockRejectedValue(new SessionStoreError('request_failed', 'denied', { status: 403 }));
  await assert.rejects(run(), /denied/);
  assert.equal(get.mock.calls.length + remove.mock.calls.length, 0);
});
