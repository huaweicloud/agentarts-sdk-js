import { test, expect } from 'vitest';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';

// The plugin declares `agent/pre-step` (and friends) as ambient Cordis events
// through its module augmentation; redeclare the minimum here so this suite
// typechecks independently of the plugin's types.
declare module '@deepseek-ai/cordis' {
  interface Events {
    'agent/pre-step': () => void;
  }
}

/**
 * The recall reconfiguration scope must own every registration it makes.
 *
 * Cordis 4 scopes an effect to the disposer its callback *returns*: nested
 * `ctx.effect`/`ctx.on` calls made while another effect's callback is running
 * attach to the plugin fiber and survive that outer effect's disposal. A
 * reconfiguration loop that registers tools, prompt sections or listeners
 * through nested effects would therefore stack registrations on every
 * settings save until the process restarts.
 *
 * This suite runs against the real `@deepseek-ai/cordis` (not the fake
 * context of integration.test.ts) to lock the real semantics in.
 */

test('an effect disposing its returned teardown removes nested registrations', () => {
  const ctx = new Context();
  const listeners: string[] = [];
  let toolCount = 0;
  const registrations: Array<() => void> = [];

  // The shape configureRecall uses: one outer effect whose callback runs the
  // appliers and returns a composed teardown.
  const configure = () => {
    const teardown: Array<() => void> = [];
    // Simulated applyTools: takes the registration's own disposer.
    toolCount += 1;
    teardown.push(() => {
      toolCount -= 1;
    });
    // Simulated applyRecall: a real ctx.on through a returned disposer.
    const off = ctx.on('agent/pre-step', () => listeners.push('hit'));
    teardown.push(off);
    return ctx.effect(() => () => {
      for (const dispose of teardown.reverse()) dispose();
    }, 'recall settings');
  };

  let dispose = configure();
  ctx.emit('agent/pre-step');
  assert.equal(listeners.length, 1);
  assert.equal(toolCount, 1);

  // Reconfigure: dispose the previous scope, register a fresh one.
  dispose();
  dispose = configure();
  ctx.emit('agent/pre-step');
  assert.equal(listeners.length, 2, 'exactly one listener answers per event');
  assert.equal(toolCount, 1, 'the tool registration did not stack');
  dispose();
});

test('nested ctx.on inside an effect callback leaks when not returned — the hazard this plugin must avoid', () => {
  const ctx = new Context();
  let hits = 0;
  const dispose = ctx.effect(() => {
    // NOT returned: real Cordis attaches this to the fiber, not the effect.
    ctx.on('agent/pre-step', () => {
      hits += 1;
    });
    return () => {};
  }, 'leaky scope');
  dispose();
  ctx.emit('agent/pre-step');
  // The disposoed effect could not remove the listener: this is the bug the
  // composed-teardown shape exists to prevent. If Cordis ever changes this
  // scoping, this test failing tells us the plugin can simplify.
  assert.equal(hits, 1, 'real Cordis lets the nested listener leak — the plugin must return disposers');
  expect(true).toBe(true);
});
