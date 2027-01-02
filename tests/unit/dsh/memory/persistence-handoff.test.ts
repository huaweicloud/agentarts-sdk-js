import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { test, vi } from 'vitest';
import {
  apply,
  Config,
  inject,
  name,
} from '../../../../packages/dsh-agentarts-memory/src/index.js';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';

function install(ctx: Context) {
  return ctx.plugin(
    { name, inject, apply, Config } as unknown as Parameters<Context['plugin']>[0],
    {
      spaceId: 'space',
      apiKey: 'test',
      endpoint: 'https://memory.example.com',
      memory: { enabled: false },
    },
  );
}

test('a configured reinstall waits for JSONL consumers to unload and releases persistence on removal', async (t) => {
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  ctx.provide('tools', {});
  const jsonl = { local: true };
  const previous = ctx.plugin({
    name: 'session-persistence-jsonl-service',
    apply(scope: Context) {
      scope.provide('sessionPersistence', jsonl);
    },
  });
  await previous;
  let release!: () => void;
  const drain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await ctx.plugin({
    inject: ['sessionPersistence'],
    apply(scope: Context) {
      scope.effect(() => () => drain);
    },
  });

  const retiring = previous.dispose();
  const plugin = install(ctx);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(ctx.get('sessionPersistence'), undefined);
    assert.equal(ctx.get('sessionPersistence', false), jsonl);
    ctx.provide('unrelated', {});
    assert.equal(ctx.get('sessionPersistence', false), jsonl);
  } finally {
    release();
  }
  await retiring;
  await plugin;
  assert.ok(ctx.get('sessionPersistence') instanceof DshSessionPersistence);
  await plugin.dispose();
  assert.equal(ctx.get('sessionPersistence', false), undefined);
  ctx.provide('sessionPersistence', jsonl);
  assert.equal(ctx.get('sessionPersistence'), jsonl);
});

test('a persistent conflict times out without replacing the other provider', async (t) => {
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  ctx.provide('tools', {});
  const incumbent = { other: true };
  const remove = ctx.provide('sessionPersistence', incumbent);
  vi.useFakeTimers();
  try {
    const failed = assert.rejects(
      Promise.resolve(install(ctx)),
      /Timed out waiting for sessionPersistence/,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
    assert.equal(ctx.get('sessionPersistence'), incumbent);
    await remove();
    assert.equal(ctx.get('sessionPersistence', false), undefined);
    assert.equal(vi.getTimerCount(), 0);
  } finally {
    vi.useRealTimers();
  }
});
