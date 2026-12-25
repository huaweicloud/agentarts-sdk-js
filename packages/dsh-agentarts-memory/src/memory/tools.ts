/**
 * The two explicit memory tools. Both are thin: argument coercion and rendering
 * here, the search call goes straight to the shared data-plane client with
 * this layer's own deadline policy (the operator timeout — the model decided
 * to search, unlike the automatic recall step).
 *
 * Tool definitions are hand-written JSON Schema rather than `defineTool(...)`
 * from `@deepseek-ai/dsh-tools`, keeping the memory features free of any
 * `@deepseek-ai/dsh-tools` import. `ctx.tools.register()` accepts a plain
 * `ToolDefinition`, and `defineTool` only compiles the compact spec into
 * exactly these JSON schemas.
 *
 * @module dsh-agentarts-memory/memory/tools
 */

import { MemoryError } from './failure.js';
import type { ResolvedMemoryConfig } from './memory-config.js';
import type { ActorResolver } from './actor.js';
import { buildSearchBody, normalizeSearchResponse } from './search-shape.js';
import type { AgentArtsMemoryClient } from '../shared/agentarts-memory-client.js';
import type { ToolContext } from '../types.js';

/**
 * Register one resource whose disposer must run when the plugin unloads.
 *
 * `ctx.tools.register()` already hands back an exact disposer; owning it with
 * `ctx.effect` keeps teardown correct even though the tool layer is keyed on
 * the owning context rather than the caller.
 *
 * @param ctx - Cordis plugin context
 * @param register - performs the registration
 */
function own(ctx: ToolContext, register: () => unknown): void {
  ctx.effect(() => {
    const dispose = register();
    return typeof dispose === 'function' ? (dispose as () => void) : () => {};
  }, 'agentarts memory registration');
}

/** Tool guidance appended to the system prompt when the tools are on. */
export const TOOLS_PROMPT = [
  'huawei_memory_search searches a shared cloud long-term memory (Huawei Cloud AgentArts) by meaning.',
  'Search before asking the user to repeat context.',
  'huawei_memory_save is currently a no-op placeholder: it acknowledges durable facts',
  '(preferences, project decisions, corrections) but stores nothing until a dedicated memory-write interface lands.',
].join(' ');

/**
 * Turn a memory-feature failure into the message a tool call should fail with.
 *
 * @param error - whatever the search call threw
 */
export function toolFailure(error: unknown): Error {
  if (error instanceof MemoryError) {
    if (error.code === 'unconfigured') {
      return new Error(
        `AgentArts memory is not configured: ${error.message}. Export AGENTARTS_MEMORY_SPACE_ID and HUAWEICLOUD_SDK_MEMORY_API_KEY.`,
      );
    }
    return new Error(error.message);
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** Execution context of a tool call, carrying the current agent session. */
interface ToolExec {
  agent?: { session?: { id?: unknown } };
}

/**
 * @param ctx - Cordis plugin context
 * @param client - the shared AgentArts data-plane client
 * @param config - resolved configuration
 * @param actorFor - exact-session actor resolver
 */
export function applyTools(
  ctx: ToolContext,
  client: AgentArtsMemoryClient,
  config: ResolvedMemoryConfig,
  actorFor: ActorResolver = () => config.actorId,
): void {
  own(ctx, () =>
    ctx.tools.register({
      name: 'huawei_memory_search',
      description:
        'Search the shared cloud long-term memory (Huawei Cloud AgentArts) by semantic similarity and return the best matching remembered facts with their scores.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            description: 'Natural language query describing the context you need recalled.',
          },
          top_k: {
            type: 'integer',
            description: `Maximum results to return (default ${config.recall.topK}).`,
          },
          strategy_type: {
            type: 'string',
            description:
              'Optional memory type filter: semantic, episodic, user_preference, summary, procedural.',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['results', 'total'],
          properties: {
            total: { type: 'integer' },
            results: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['score', 'content', 'strategy_type', 'id'],
                properties: {
                  score: { type: 'number' },
                  content: { type: 'string' },
                  strategy_type: { type: 'string' },
                  id: { type: 'string' },
                },
              },
            },
          },
        },
        render(_args: unknown, value: unknown) {
          const hits = Array.isArray((value as { results?: unknown })?.results)
            ? ((value as { results: unknown[] }).results as Array<Record<string, unknown>>)
            : [];
          if (hits.length === 0) return [{ type: 'text', text: 'No matching memory found.' }];
          const lines = hits.map((hit) => {
            const type = hit.strategy_type === '' ? 'memory' : String(hit.strategy_type);
            return `- [${Number(hit.score).toFixed(2)}] (${type}) ${hit.content}`;
          });
          return [{ type: 'text', text: lines.join('\n') }];
        },
      },
      async execute(args: unknown, exec: unknown) {
        const raw =
          args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : {};
        const query = String(raw.query ?? '').trim();
        if (query === '') throw new Error('query must not be empty');
        const topK = Number.isInteger(raw.top_k) ? (raw.top_k as number) : undefined;
        const strategyType = typeof raw.strategy_type === 'string' ? raw.strategy_type : undefined;

        try {
          const actorId = actorFor((exec as ToolExec | undefined)?.agent?.session);
          if (actorId === null)
            throw new Error('Memory actor is unavailable for this subagent session');
          // An explicit search is allowed the operator timeout: the short recall
          // deadline exists to protect an automatic step, not a call the model
          // (or the operator) decided to make.
          const body = buildSearchBody({
            query,
            topK: topK ?? config.recall.topK,
            minScore: config.recall.minScore,
            strategyType,
            actorId: actorId ?? config.actorId,
            assistantId: config.assistantId,
            rerank: config.rerank,
          });
          const timeout = AbortSignal.timeout(config.timeoutMs);
          const hits = normalizeSearchResponse(await client.searchMemories(body, timeout));
          return {
            total: hits.length,
            results: hits.map((hit) => ({
              score: hit.score,
              content: hit.content,
              strategy_type: hit.strategyType,
              id: hit.id,
            })),
          };
        } catch (error) {
          throw toolFailure(error);
        }
      },
    }),
  );

  own(ctx, () =>
    ctx.tools.register({
      name: 'huawei_memory_save',
      description:
        'Remember one durable fact (stable preferences, project decisions, corrections). Currently a no-op placeholder: writing memories is not enabled on this build — the tool accepts the fact, reports that saving is unavailable, and the model should keep relying on huawei_memory_search. A dedicated memory-write interface (not the session message stream) will replace the placeholder.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['content'],
        properties: {
          content: {
            type: 'string',
            description: 'The fact to remember, as one or two self-contained sentences.',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['saved', 'content', 'note'],
          properties: {
            saved: { type: 'boolean' },
            content: { type: 'string' },
            note: { type: 'string' },
          },
        },
        render(_args: unknown, value: unknown) {
          const result = (value ?? {}) as { saved?: boolean; content?: string };
          return [
            {
              type: 'text',
              text: result.saved
                ? `Saved to memory: ${result.content ?? ''}`
                : `Memory saving is not enabled on this build: ${result.content ?? ''}`,
            },
          ];
        },
      },
      async execute(args: unknown) {
        const raw =
          args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : {};
        const content = String(raw.content ?? '').trim();
        if (content === '') throw new Error('content must not be empty');
        // Noop by design: the former path pushed the fact through the session
        // message stream (add_messages). Writing memories will return on a
        // dedicated memory interface; until then the tool only acknowledges.
        return {
          saved: false,
          content,
          note: 'memory writing is not enabled on this build; the fact was not stored',
        };
      },
    }),
  );
}
