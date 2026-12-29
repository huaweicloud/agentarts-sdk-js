import { afterEach, beforeEach, vi } from 'vitest';
import {
  Config,
  type DshConfig,
} from '../../../../packages/dsh-agentarts-memory/src/index.js';
import type { SessionJournal } from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import type { ToolDefinition } from '../../../../packages/dsh-agentarts-memory/src/types.js';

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

/**
 * Minimal Cordis-4-shaped context that records registrations.
 *
 * Scoping follows the installed `@deepseek-ai/cordis` 4.2.1 (see
 * cordis-scope.test.ts, which locks the same semantics against the real
 * package): an effect owns exactly the disposers its callback returns.
 * Registrations made while another effect's callback is running — nested
 * `ctx.on`, nested `ctx.effect`, `ctx.tools.register`, `systemPrompt.section`
 * — attach to the plugin fiber and survive that outer effect's disposal.
 * Nothing here auto-collects them, so a caller that fails to return a
 * disposer visibly leaks instead of being silently cleaned up.
 */
export function makeCtx(services: Record<string, unknown> = {}) {
  const log = {
    journal: undefined as SessionJournal | undefined,
    tools: [] as ToolDefinition[],
    listeners: [] as Array<{ name: string; handler: any }>,
    sections: [] as Array<{ name: string; order: number; text: string }>,
    /** Effects in registration order; each dispose() runs its own teardown only. */
    effects: [] as Array<() => void>,
    /** Everything registered on the fiber (nested calls land here). */
    fiberDisposables: [] as Array<() => void>,
    warns: [] as string[],
    infos: [] as string[],
    errors: [] as string[],
  };
  // Every loader/volatile-update listener stays live until disposed; cordis
  // emits the event to all of them, so a single stored handler would shadow
  // earlier registrations (the plugin registers one per apply pass).
  const volatileHandlers: Array<(paths: string[][]) => void> = [];
  const fireVolatile = (paths: string[][]): void => {
    for (const handler of [...volatileHandlers]) handler(paths);
  };
  // Every registered item lands on the fiber; `effect` claims a registration
  // into its own teardown only through what its callback returns.
  function register<T>(items: T[], item: T): () => void {
    items.push(item);
    const dispose = () => {
      const index = items.indexOf(item);
      if (index >= 0) items.splice(index, 1);
    };
    log.fiberDisposables.push(dispose);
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
      // Real Cordis routes ctx.on through ctx.effect, but the effect only
      // owns the disposer its callback *returns* — and ctx.on's own effect
      // callback does return the unregister step, so the listener lands on
      // the plugin fiber, not in any enclosing effect's scope.
      return register(log.listeners, { name, handler });
    },
    effect(run: () => any) {
      const children: Array<() => void> = [];
      const returned = run();
      if (typeof returned === 'function') children.push(returned as () => void);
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

export const userMessage = (text: string) => ({ content: [{ type: 'text', text }] });

export const configured = (
  endpoint: string,
  memory: NonNullable<Parameters<typeof Config>[0]>['memory'] = {},
) => Config({ spaceId: 'space-1', apiKey: 'stub-key', endpoint, memory }) as DshConfig;
