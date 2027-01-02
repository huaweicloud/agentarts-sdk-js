import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { apply } from '../../../../packages/dsh-agentarts-memory/src/index.js';
import { makeCtx, configured } from './plugin-fixture.js';
import type { Dispose, ToolContext, ToolDefinition } from '../../../../packages/dsh-agentarts-memory/src/types.js';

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
 * reconfiguration loop that registers tools or listeners through nested
 * effects would therefore stack registrations on every settings save until
 * the process restarts.
 *
 * The first two tests run against the real `@deepseek-ai/cordis` to lock the
 * real semantics in; the regression cases drive the actual `apply()` through
 * the shared plugin fixture.
 */

test('an effect disposing its returned teardown removes nested registrations', () => {
  const ctx = new Context();
  const listeners: string[] = [];
  let toolCount = 0;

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
  // The disposed effect could not remove the listener: this is the bug the
  // composed-teardown shape exists to prevent. If Cordis ever changes this
  // scoping, this test failing tells us the plugin can simplify.
  assert.equal(hits, 1, 'real Cordis lets the nested listener leak — the plugin must return disposers');
});

/** One way a registration inside configureRecall can fail mid-round. */
type Breaker = (ctx: ToolContext) => void;

/** Make the second `ctx.tools.register` call throw (applyTools, tool #2). */
const breakSecondTool: Breaker = (ctx) => {
  const realRegister = ctx.tools.register.bind(ctx.tools);
  let calls = 0;
  ctx.tools = {
    register(definition: ToolDefinition): Dispose {
      calls += 1;
      if (calls === 2) throw new Error('second tool registration failed');
      return realRegister(definition);
    },
  };
};

/** Make the session-history tool registration throw (after both memory tools). */
const breakHistoryTool: Breaker = (ctx) => {
  const realRegister = ctx.tools.register.bind(ctx.tools);
  ctx.tools = {
    register(definition: ToolDefinition): Dispose {
      if (definition.name === 'huawei_session_history')
        throw new Error('history tool registration failed');
      return realRegister(definition);
    },
  };
};

/** Make the auto-recall `agent/pre-step` listener registration throw (after the tools). */
const breakAutoListener: Breaker = (ctx) => {
  const realOn = ctx.on.bind(ctx);
  ctx.on = (name: string, handler: (...args: any[]) => any) => {
    if (name === 'agent/pre-step') throw new Error('auto listener registration failed');
    return realOn(name, handler);
  };
};

/** Mount a fake persistence lookup so huawei_session_history registers too. */
function withSessionHistory() {
  const services: Record<string, unknown> = {};
  const made = makeCtx(services);
  Object.defineProperty(services, 'sessionPersistence', {
    configurable: true,
    get: () => (made.log.journal ? { journal: made.log.journal, disposing: false } : undefined),
  });
  return made;
}

test.each([
  { label: 'the second tool registration throws', break: breakSecondTool, error: /second tool registration failed/ },
  { label: 'the history tool registration throws', break: breakHistoryTool, error: /history tool registration failed/ },
  { label: 'the auto listener registration throws', break: breakAutoListener, error: /auto listener registration failed/ },
])('apply rolls back every registration when $label', async ({ break: breakRegistration, error }) => {
  const { ctx, log } = withSessionHistory();
  breakRegistration(ctx);
  await assert.rejects(
    apply(ctx, configured('http://127.0.0.1:1', { tools: { enabled: true }, recall: { mode: 'auto' } })),
    error,
  );
  assert.equal(log.tools.length, 0, 'no memory tool survives the failed round');
  assert.equal(log.sections.length, 0, 'no prompt section was ever registered');
  assert.equal(
    log.listeners.filter((listener) => listener.name === 'agent/pre-step').length,
    0,
    'no pre-step listener survives the failed round',
  );
  // When the failure lands after the tools were registered, the tool-origin
  // flag must be back off: a memory-named tool call is foreign again.
  if (log.journal?.toolOrigin) {
    assert.equal(
      log.journal.toolOrigin.classify('session', {
        type: 'tool/call',
        payload: { type: 'tool/call', data: { name: 'huawei_memory_search', callId: 'call-1' } },
      }),
      'foreign',
      'toolsActive was reset by the failed round',
    );
  }
});
