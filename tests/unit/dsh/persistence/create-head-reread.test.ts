import { test } from 'vitest';
import assert from 'node:assert/strict';

import {
  dshCodec,
  type DshEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import {
  SessionJournal,
  type MemoryStore,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import { SessionStoreError } from '../../../../packages/dsh-agentarts-memory/src/shared/session-store-error.js';

// Guards for create()'s supplementary head read: when the platform's create
// API returns only the session id (no meta), the journal re-reads the head
// after the seed is committed. A failure of that read must never delete the
// already-committed history — the SessionPersistence.create contract only
// cleans up an initialization whose writes did not land.

const id = 'fixture-session';
const header = { id, createdAt: 1000 };

const record = (seq: number): DshEvent => ({
  type: 'session/end-seed',
  payload: { type: 'session/end-seed', seq, time: 1000, data: { inherited: true } },
});

const unavailable = () => new SessionStoreError('unavailable', 'HTTP 503', { status: 503 });

function store(options: { idOnly?: boolean; headFailures?: unknown[] } = {}) {
  const deleted: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const heads = options.headFailures ?? [];
  const persisted: Array<Record<string, unknown>> = [];
  const fake: MemoryStore & { deleted: string[] } = {
    storageNamespace: 'test://space',
    deleted,
    async createSession(body: Record<string, unknown>) {
      // A create response that carries only the id: the common static fork
      // shape where meta must be fetched separately.
      return options.idOnly ? { id: body.id } : body;
    },
    async getSession(sessionId: string) {
      if (heads.length) throw heads.shift();
      const created = persisted.find((entry) => entry.id === sessionId);
      if (!created)
        throw new SessionStoreError('not_found', 'missing session', {
          status: 404,
          code: 'AgentArts.01020005',
        });
      return created;
    },
    async listSessions() {
      return { items: persisted };
    },
    async listMessages(
      sessionId: string,
      { offset = 0, limit = 100 }: { offset?: number; limit?: number } = {},
    ) {
      const stored = sessionId === id ? rows : [];
      return { total: stored.length, offset, items: stored.slice(offset, offset + limit) };
    },
    async appendMessages(sessionId: string, body: Record<string, unknown>) {
      const appended = (body.messages as Array<Record<string, unknown>>).map((message, at) => ({
        ...message,
        seq: (body.prev_seq as number) + at + 1,
      }));
      if (sessionId === id) rows.push(...appended);
      return { count: appended.length, messages: appended };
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
  // createSession has to record the persisted head for later getSession calls.
  const original = fake.createSession.bind(fake);
  (fake as { createSession: MemoryStore['createSession'] }).createSession = async (body) => {
    const result = await original(body);
    persisted.push(body as Record<string, unknown>);
    return result;
  };
  return fake;
}

test('an id-only create commits the seed, then a failed head re-read keeps the history', async () => {
  // The platform returns only the id; the seed writes succeed and are
  // confirmed by receipts; the supplementary head read then fails.
  const headFailure = unavailable();
  const fake = store({ idOnly: true, headFailures: [headFailure] });
  const queue = await (async () => {
    const journal = new SessionJournal(fake as MemoryStore, dshCodec);
    let caught: unknown;
    const created = await journal
      .create(id, 'dsh/v1', header, { records: [record(0)] })
      .catch((error: unknown) => {
        caught = error;
        return undefined;
      });
    assert.equal(caught, headFailure, 'the head re-read failure is the reported error');
    return created;
  })();
  assert.equal(queue, undefined);
  assert.deepEqual((fake as { deleted: string[] }).deleted, [], 'no DELETE after a committed seed');
  // The committed history is still readable through a later open.
  const journal = new SessionJournal(fake as MemoryStore, dshCodec);
  const reopened = await journal.open(id);
  assert.equal(reopened.next, 1, 'the seed survived the failed head re-read');
  await reopened.close();
});

test('an id-only create whose seed write fails still cleans the Session up', async () => {
  // The complementary path: the initialization write itself fails, so the
  // half-created Session must be removed and the id stays retryable.
  const failure = unavailable();
  const fake = store({ idOnly: true });
  (fake as { appendMessages: MemoryStore['appendMessages'] }).appendMessages = async () => {
    throw failure;
  };
  const journal = new SessionJournal(fake as MemoryStore, dshCodec);
  await assert.rejects(
    journal.create(id, 'dsh/v1', header, { records: [record(0)] }),
    (error: unknown) => error === failure,
  );
  assert.deepEqual((fake as { deleted: string[] }).deleted, [id], 'an uncommitted seed is removed');
});
