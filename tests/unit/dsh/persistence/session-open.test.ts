import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';

import { dshCodec } from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';
import {
  SessionJournal,
  SessionSeedPendingError,
  type MemoryStore,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import { SessionStoreError } from '../../../../packages/dsh-agentarts-memory/src/shared/session-store-error.js';

const id = 'fixture-session';
const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1000, isSeeded: false };

function session(initialCount = 0) {
  return {
    id,
    meta: {
      harness: {
        format: 'dsh/v1',
        storage: 'messages/v1',
        header,
        initial_event_count: initialCount,
      },
    },
  };
}

const notFound = (code: string) =>
  new SessionStoreError('not_found', 'Resource not found', { status: 404, code });

/** Mount the persistence service on a fresh Cordis context over a fake store. */
async function mountPersistence(store: unknown) {
  const ctx = new Context();
  await ctx.plugin(DshSessionPersistence, new SessionJournal(store as MemoryStore, dshCodec));
  return {
    persistence: ctx.sessionPersistence,
    dispose: () => ctx.fiber.dispose(),
  };
}

test('read open treats a confirmed missing Session as not found', async (t) => {
  const { persistence, dispose } = await mountPersistence({
    async getSession() {
      throw notFound('AgentArts.01020005');
    },
  });
  t.onTestFinished(dispose);
  await assert.rejects(persistence.open(id as never, 'read'), SessionPersistenceNotFoundError);
});

test('read open propagates an unconfirmed Session 404', async (t) => {
  const error = notFound('AgentArts.01020008');
  const { persistence, dispose } = await mountPersistence({
    async getSession() {
      throw error;
    },
  });
  t.onTestFinished(dispose);
  await assert.rejects(
    persistence.open(id as never, 'read'),
    (actual: unknown) => actual === error,
  );
});

test('read open propagates a Messages 404 and write open retains its existing mapping', async (t) => {
  const error = notFound('AgentArts.01020005');
  const { persistence, dispose } = await mountPersistence({
    async getSession() {
      return session();
    },
    async listMessages() {
      throw error;
    },
  });
  t.onTestFinished(dispose);
  await assert.rejects(
    persistence.open(id as never, 'read'),
    (actual: unknown) => actual === error,
  );
  await assert.rejects(persistence.open(id as never, 'write'), SessionPersistenceNotFoundError);
});

test('read open preserves ready and pending seed handling', async (t) => {
  let initialCount = 0;
  const { persistence, dispose } = await mountPersistence({
    async getSession() {
      return session(initialCount);
    },
    async listMessages() {
      return { total: 0, offset: 0, items: [] };
    },
  });
  t.onTestFinished(dispose);
  const handle = await persistence.open(id as never, 'read');
  assert.deepEqual(handle.header, header);
  assert.deepEqual((await handle.read()).events, []);
  await handle.close();

  initialCount = 1;
  await assert.rejects(persistence.open(id as never, 'read'), SessionSeedPendingError);
});

test('stat mirrors read open missing and failure semantics', async (t) => {
  let mode = 'missing';
  const { persistence, dispose } = await mountPersistence({
    async getSession() {
      if (mode === 'missing') throw notFound('AgentArts.01020005');
      if (mode === 'unconfirmed') throw notFound('AgentArts.01020008');
      return session(mode === 'pending' ? 1 : 0);
    },
    async listMessages() {
      if (mode === 'messages404') throw notFound('AgentArts.01020005');
      return { total: 0, offset: 0, items: [] };
    },
  });
  t.onTestFinished(dispose);
  assert.equal(
    await persistence.stat(id as never),
    undefined,
    'confirmed missing Session is absent',
  );

  mode = 'ready';
  assert.deepEqual(await persistence.stat(id as never), { header, revision: '0', eventCount: 0 });

  mode = 'pending';
  assert.equal(await persistence.stat(id as never), undefined, 'a pending seed is not listed yet');

  mode = 'unconfirmed';
  await assert.rejects(
    persistence.stat(id as never),
    (actual: unknown) =>
      actual instanceof SessionStoreError && actual.code === 'AgentArts.01020008',
  );

  mode = 'messages404';
  await assert.rejects(
    persistence.stat(id as never),
    (actual: unknown) =>
      actual instanceof SessionStoreError && actual.code === 'AgentArts.01020005',
    'a Messages read failure must not hide the session from listings',
  );
});
