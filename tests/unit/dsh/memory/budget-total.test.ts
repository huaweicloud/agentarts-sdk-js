import { afterEach, beforeEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import {
  apply,
  Config,
  type DshConfig,
} from '../../../../packages/dsh-agentarts-memory/src/index.js';
import type { SessionJournal } from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import type { ToolDefinition } from '../../../../packages/dsh-agentarts-memory/src/types.js';
import { makeSession } from './session.js';
import { startStub } from './stub.js';

// ---------------------------------------------------------------------------
// PR #59 round 8, finding 2: the preference lane and the task lane share ONE
// total budget. Each lane used to render against its own quota and the two
// blocks were concatenated, so a round where both lanes spent in full could
// deliver 150% of `recall.tokenBudget` in a single injected message.
// ---------------------------------------------------------------------------

beforeEach(() => {
  for (const key of [
    'AGENTARTS_MEMORY_SPACE_ID',
    'AGENTARTS_MEMORY_DATA_ENDPOINT',
    'AGENTARTS_MEMORY_USER_ID',
    'DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED',
    'DSH_AGENTARTS_MEMORY_EXTRACT_TYPES',
    'HUAWEICLOUD_SDK_MEMORY_API_KEY',
  ])
    vi.stubEnv(key, undefined);
});
afterEach(() => vi.unstubAllEnvs());

/** Minimal Cordis-shaped context mirroring integration.test.ts's makeCtx. */
function makeCtx(services: Record<string, unknown> = {}) {
  const log = {
    journal: undefined as SessionJournal | undefined,
    tools: [] as ToolDefinition[],
    listeners: [] as Array<{ name: string; handler: any }>,
    sections: [] as Array<{ name: string; order: number; text: string }>,
    effects: [] as Array<() => void>,
    warns: [] as string[],
    infos: [] as string[],
    errors: [] as string[],
    fiberDisposables: [] as Array<() => void>,
  };
  let scope: Array<() => void> | undefined;
  const volatileHandlers: Array<(paths: string[][]) => void> = [];
  const fireVolatile = (paths: string[][]): void => {
    for (const handler of [...volatileHandlers]) handler(paths);
  };
  function register<T>(items: T[], item: T): () => void {
    items.push(item);
    const dispose = () => {
      const index = items.indexOf(item);
      if (index >= 0) items.splice(index, 1);
    };
    scope?.push(dispose);
    return dispose;
  }
  const ctx = {
    async plugin(_service: unknown, journal: SessionJournal) {
      log.journal = journal;
    },
    on(name: string, handler: any) {
      if (name === 'loader/volatile-update') {
        volatileHandlers.push(handler);
        return () => {
          const index = volatileHandlers.indexOf(handler);
          if (index >= 0) volatileHandlers.splice(index, 1);
        };
      }
      const dispose = register(log.listeners, { name, handler });
      log.fiberDisposables.push(dispose);
      return dispose;
    },
    effect(run: () => any) {
      const children: Array<() => void> = [];
      const parent = scope;
      scope = children;
      try {
        const returned = run();
        if (typeof returned === 'function') children.push(returned as () => void);
      } finally {
        scope = parent;
      }
      const dispose = () => {
        remove();
        for (const child of children.splice(0).reverse()) child();
      };
      const remove = register(log.effects, dispose);
      return dispose;
    },
    get(name: string) {
      if (name === 'systemPrompt')
        return { section: (section: any) => register(log.sections, section) };
      if (Object.prototype.hasOwnProperty.call(services, name)) return services[name];
      return undefined;
    },
    reflect: { get: () => undefined },
    tools: { register: (definition: ToolDefinition) => register(log.tools, definition) },
    logger: {
      warn: (message: string) => void log.warns.push(message),
      info: (message: string) => void log.infos.push(message),
      error: (message: string) => void log.errors.push(message),
    },
  };
  return {
    ctx: ctx as unknown as import('../../../../packages/dsh-agentarts-memory/src/types.js').ToolContext,
    log,
    configChanged: fireVolatile,
  };
}

const userMessage = (text: string) => ({ content: [{ type: 'text', text }] });

const configured = (
  endpoint: string,
  memory: NonNullable<Parameters<typeof Config>[0]>['memory'] = {},
) =>
  Config({ spaceId: 'space-1', apiKey: 'stub-key', endpoint, memory }) as DshConfig;

test('both lanes at full budget still respect the single total (RFC 0009)', async (t) => {
  const stub = await startStub({
    responseFor(_url, body) {
      if (body?.strategy_type === 'user_preference')
        return {
          records: [
            {
              record: {
                id: 'p1',
                // 300 chars: oversized for the preference lane on its own.
                content: '偏好：' + '用中文回答，偏好内容超出额度，'.repeat(19),
                strategy_type: 'user_preference',
              },
              score: 0,
            },
          ],
        };
      return {
        records: [
          {
            record: {
              id: 't1',
              // 100 repeats ≈ 1418 chars: fits the task lane's standalone
              // share of the total (≈1740 content chars), but never what the
              // preference section leaves (≈1367) — so it drops only because
              // the two lanes share ONE budget, and it is skipped whole.
              content: '任务记录：' + '历史任务细节超出任务区额度，'.repeat(100),
              strategy_type: 'semantic',
            },
            score: 0.91,
          },
          {
            record: {
              id: 't2',
              // Short: fits the remaining total, so BOTH sections render.
              content: '任务记录：部署前先跑回归测试。',
              strategy_type: 'semantic',
            },
            score: 0.85,
          },
        ],
      };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      recall: { mode: 'auto', minQueryChars: 1, tokenBudget: 600, preferenceTokenBudget: 150 },
    }),
  );
  const hook = log.listeners[0].handler;
  const { session } = makeSession();
  const decision = await hook({ step: 1, agent: { session } }, async () => ({
    kind: 'enter',
    messages: [userMessage('帮我构建这个插件')],
  }));
  assert.equal(decision.messages.length, 2, 'the recall message was injected');
  const text = decision.messages[0].content[0].text;
  // The whole message fits the round's single total: 600 tokens × 3 chars.
  assert.ok(text.length <= 1800, `message must fit the total budget, got ${text.length}`);
  // Both sections render; the oversized task hit is the one that dropped.
  assert.match(text, /Standing user preferences/);
  assert.match(text, /AgentArts memory/);
  assert.match(text, /部署前先跑回归测试/);
  assert.doesNotMatch(text, /历史任务细节超出任务区额度/);
});

test('a preference budget above the total still caps at the total', async (t) => {
  const stub = await startStub({
    responseFor(_url, body) {
      if (body?.strategy_type === 'user_preference')
        return {
          records: [
            {
              record: {
                id: 'p1',
                content: '偏好：' + '超大规模偏好内容，'.repeat(200),
                strategy_type: 'user_preference',
              },
              score: 0,
            },
          ],
        };
      return {
        records: [
          {
            record: {
              id: 't1',
              content: '任务记录：' + '历史任务细节，'.repeat(100),
              strategy_type: 'semantic',
            },
            score: 0.91,
          },
        ],
      };
    },
  });
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, {
      // preferenceTokenBudget (2400) > tokenBudget (600): the preference lane
      // must render against min(2400, 600), never uncapped.
      recall: { mode: 'auto', minQueryChars: 1, tokenBudget: 600, preferenceTokenBudget: 800 },
    }),
  );
  const hook = log.listeners[0].handler;
  const { session } = makeSession();
  const decision = await hook({ step: 1, agent: { session } }, async () => ({
    kind: 'enter',
    messages: [userMessage('帮我构建这个插件')],
  }));
  assert.equal(decision.messages.length, 2, 'the recall message was injected');
  const text = decision.messages[0].content[0].text;
  assert.ok(text.length <= 1800, `message must fit the total budget, got ${text.length}`);
});
