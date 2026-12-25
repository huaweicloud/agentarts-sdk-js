import { test } from 'vitest';
import assert from 'node:assert/strict';

import {
  createDshCodec,
  dshCodec,
  type DshEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import {
  SessionJournal,
  type MemoryStore,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import { SessionStoreError } from '../../../../packages/dsh-agentarts-memory/src/shared/session-store-error.js';

// Guards for the create() failure path: a Session whose seed never landed must
// not stay initializing forever and block its id from being retried.

const id = 'fixture-session';
const header = { id, createdAt: 1000 };
const record: DshEvent = {
  type: 'session/end-seed',
  payload: { type: 'session/end-seed', seq: 0, time: 1000, data: { inherited: true } },
};
const unavailable = () => new SessionStoreError('unavailable', 'HTTP 503', { status: 503 });

const journal = (store: unknown) => new SessionJournal(store as MemoryStore, dshCodec);

test('removes the Session when the seed cannot be committed', async () => {
  const deleted: string[] = [];
  const store = {
    async createSession(body: Record<string, unknown>) {
      return body;
    },
    async appendMessages() {
      throw unavailable();
    },
    async getMessage() {
      throw new SessionStoreError('not_found', 'missing message', {
        status: 404,
        code: 'AgentArts.01020005',
      });
    },
    async deleteSession(sessionId: string) {
      deleted.push(sessionId);
    },
  };
  const failure = unavailable();
  store.appendMessages = async () => {
    throw failure;
  };
  await assert.rejects(
    journal(store).create(id, 'dsh/v1', header, { records: [record] }),
    (error: unknown) => error === failure,
  );
  assert.deepEqual(
    deleted,
    [id],
    'the half-created Session must be deleted so the id stays retryable',
  );
});

test('keeps foreign Sessions when creation is rejected up front', async () => {
  const deleted: string[] = [];
  const exists = new SessionStoreError('already_exists', 'Session exists', {
    status: 409,
    code: 'AgentArts.01020101',
  });
  const store = {
    async createSession() {
      throw exists;
    },
    async deleteSession(sessionId: string) {
      deleted.push(sessionId);
    },
  };
  await assert.rejects(
    journal(store).create(id, 'dsh/v1', header, { records: [record] }),
    (error: unknown) => error === exists,
  );
  assert.deepEqual(
    deleted,
    [],
    'an already-existing Session may belong to another owner and must not be deleted',
  );
});

test('still reports the seed failure when cleanup itself fails', async () => {
  const store = {
    async createSession(body: Record<string, unknown>) {
      return body;
    },
    async appendMessages() {
      throw unavailable();
    },
    async getMessage() {
      throw new SessionStoreError('not_found', 'missing message', {
        status: 404,
        code: 'AgentArts.01020005',
      });
    },
    async deleteSession() {
      throw unavailable();
    },
  };
  const failure = unavailable();
  store.appendMessages = async () => {
    throw failure;
  };
  await assert.rejects(
    journal(store).create(id, 'dsh/v1', header, { records: [record] }),
    (error: unknown) =>
      error instanceof AggregateError &&
      (error as AggregateError).errors[0] === failure &&
      ((error as AggregateError).errors[1] as SessionStoreError).status === 503,
  );
});

test('only a confirmed missing Session counts as a successful cleanup', async () => {
  const failure = unavailable();
  for (const code of ['AgentArts.01020005', 'other-404']) {
    const missing = new SessionStoreError('not_found', 'missing', { status: 404, code });
    const cleanup = journal({
      async deleteSession() {
        throw missing;
      },
    }).removeSeed(id, failure);
    if (code === 'AgentArts.01020005') await cleanup;
    else
      await assert.rejects(
        cleanup,
        (error: unknown) =>
          error instanceof AggregateError &&
          (error as AggregateError).errors[0] === failure &&
          (error as AggregateError).errors[1] === missing,
      );
  }
});

test('a successful create is untouched by the cleanup path', async () => {
  const deleted: string[] = [];
  const rows: Array<{ meta: string }> = [];
  const store = {
    async createSession(body: Record<string, unknown>) {
      return body;
    },
    async appendMessages(sessionId: string, body: Record<string, unknown>) {
      const appended = (body.messages as Array<Record<string, unknown>>).map((message, index) => ({
        ...message,
        seq: (body.prev_seq as number) + index + 1,
      }));
      rows.push(...(appended as unknown as Array<{ meta: string }>));
      return { count: appended.length, messages: appended };
    },
    async deleteSession(sessionId: string) {
      deleted.push(sessionId);
    },
  };
  const queue = await journal(store).create(id, 'dsh/v1', header, { records: [record] });
  await queue.close();
  assert.deepEqual(deleted, []);
  assert.equal(queue.next, 1);
  assert.equal(JSON.parse(rows[0]!.meta).harness.type, 'session/end-seed');
});

test('an identity codec stamps actor and assistant on the created Session', async () => {
  const created: Record<string, unknown>[] = [];
  const store = {
    async createSession(body: Record<string, unknown>) {
      created.push(body);
      return body;
    },
    async appendMessages(sessionId: string, body: Record<string, unknown>) {
      const appended = (body.messages as unknown[]).map((message, index) => ({
        ...(message as object),
        seq: (body.prev_seq as number) + index + 1,
      }));
      return { count: appended.length, messages: appended };
    },
    async deleteSession() {},
  };
  const queue = await new SessionJournal(
    store as unknown as MemoryStore,
    createDshCodec({ actorId: 'user-7', assistantId: 'dsh' }),
  ).create(id, 'dsh/v1', header);
  await queue.close();
  // The Session itself carries the identity the platform attributes
  // extraction to; the default codec writes none of these fields.
  assert.equal(created.length, 1);
  assert.equal(created[0]!.id, id);
  assert.equal(created[0]!.actor_id, 'user-7');
  assert.equal(created[0]!.assistant_id, 'dsh');
});
