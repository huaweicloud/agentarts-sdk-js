import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';
import {
  SessionJournal,
  type MemoryStore,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import { dshCodec } from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';

const cwd = '/workspace/example';
const sessionId = 'session-restored';

interface FakeWorkspace {
  id: string;
  attachSession(id: string): Promise<void>;
}

async function mount(
  t: { onTestFinished(fn: () => unknown): void },
  registry: Record<string, unknown> | undefined,
) {
  const ctx = new Context();
  if (registry !== undefined) ctx.provide('workspaceRegistry', registry);
  await ctx.plugin(DshSessionPersistence, new SessionJournal({} as MemoryStore, dshCodec));
  t.onTestFinished(() => ctx.fiber.dispose());
  const created = (payload: unknown) => (ctx as any).serial('agent/created', payload);
  return { ctx, created, dispose: () => ctx.fiber.dispose() };
}

const resumed = (overrides: Record<string, unknown> = {}) => ({
  source: 'resume',
  agent: {
    id: sessionId,
    session: { id: sessionId, header: { id: sessionId, cwd } },
  },
  ...overrides,
});

test('a resumed restored session attaches to the unique workspace at its cwd', async (t) => {
  const attached: string[] = [];
  let lookedUp = '';
  const workspace: FakeWorkspace = {
    id: 'ws-original',
    async attachSession(id) {
      attached.push(id);
    },
  };
  const { created, dispose } = await mount(t, {
    resolveBySession: () => undefined,
    async findByMainDirectory(path: string) {
      lookedUp = path;
      return [workspace];
    },
  });
  await created(resumed());
  dispose();
  assert.deepEqual(attached, [sessionId]);
  assert.equal(lookedUp, cwd);
});

test('resumed sessions already grouped, new sessions, and ambiguous or missing matches are left alone', async (t) => {
  const attached: string[] = [];
  const workspace: FakeWorkspace = {
    id: 'ws-original',
    async attachSession(id) {
      attached.push(id);
    },
  };
  const cases: Array<{
    label: string;
    registry: Record<string, unknown>;
    payload: unknown;
  }> = [
    {
      label: 'already grouped',
      registry: {
        resolveBySession: () => workspace,
        findByMainDirectory: async () => [workspace],
      },
      payload: resumed(),
    },
    {
      label: 'new session (startup)',
      registry: {
        resolveBySession: () => undefined,
        findByMainDirectory: async () => [workspace],
      },
      payload: { ...resumed(), source: 'startup' },
    },
    {
      label: 'no workspace starts in cwd',
      registry: {
        resolveBySession: () => undefined,
        findByMainDirectory: async () => [],
      },
      payload: resumed(),
    },
    {
      label: 'multiple workspaces share cwd',
      registry: {
        resolveBySession: () => undefined,
        findByMainDirectory: async () => [workspace, { ...workspace, id: 'ws-other' }],
      },
      payload: resumed(),
    },
    {
      label: 'session header has no cwd',
      registry: {
        resolveBySession: () => undefined,
        findByMainDirectory: async () => [workspace],
      },
      payload: {
        source: 'resume',
        agent: { id: sessionId, session: { id: sessionId, header: { id: sessionId } } },
      },
    },
  ];
  for (const { registry, payload } of cases) {
    const mounted = await mount(t, registry);
    await mounted.created(payload);
    mounted.dispose();
  }
  assert.deepEqual(attached, []);
});

test('workspace lookup failures are logged and never fail the resume', async (t) => {
  const { ctx, created, dispose } = await mount(t, {
    resolveBySession: () => undefined,
    async findByMainDirectory() {
      throw new Error(`ENOENT: ${cwd}`);
    },
  });
  const warns: string[] = [];
  ctx.logger.warn = (message: string) => void warns.push(message);
  await created(resumed());
  dispose();
  assert.equal(warns.length, 1);
  assert.match(warns[0]!, /workspace grouping/);
  for (const value of [cwd, sessionId, 'ENOENT']) assert.ok(!warns[0]!.includes(value));
});

test('a host without the workspace service still resumes the session', async (t) => {
  const { created, dispose } = await mount(t, undefined);
  await created(resumed());
  dispose();
});
