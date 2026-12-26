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

import type { Session } from '@deepseek-ai/dsh-session';
import { memoryRef, renderMemory, type RecallContext } from './context.js';
import { classifyFailure, MemoryError } from './failure.js';
import type { ResolvedMemoryConfig } from './memory-config.js';
import type { SessionIdentities } from '../shared/identity.js';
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
  'Search before asking the user to repeat context. Memories already in context are counted but omitted.',
  'huawei_memory_save is currently a no-op placeholder: it acknowledges durable facts',
  '(preferences, project decisions, corrections) but stores nothing until a dedicated memory-write interface lands.',
].join(' ');

/** Execution context of a tool call, carrying the current agent session. */
interface ToolExec {
  agent?: { session?: Session };
}

/** Validated canonical tool output is the input to both DSH projections. */
function searchOutput(value: unknown) {
  const result = value as {
    already_in_context: number;
    results: Array<{
      id: string;
      version: string;
      score: number;
      content: string;
      strategy_type: string;
    }>;
  };
  const hits = result.results.map(({ strategy_type, ...hit }) => ({
    ...hit,
    strategyType: strategy_type,
  }));
  return { hits, skipped: result.already_in_context };
}

/**
 * @param ctx - Cordis plugin context
 * @param client - the shared AgentArts data-plane client
 * @param config - resolved configuration
 * @param context - shared view of committed recall and search messages
 * @param identities - the plugin's platform-identity policy
 */
export function applyTools(
  ctx: ToolContext,
  client: AgentArtsMemoryClient,
  config: ResolvedMemoryConfig,
  context: RecallContext,
  identities: SessionIdentities,
): void {
  own(ctx, () =>
    ctx.tools.register({
      name: 'huawei_memory_search',
      description:
        'Search the shared cloud long-term memory (Huawei Cloud AgentArts) by semantic similarity and return matching facts with their scores. Matches already in context are counted in already_in_context and omitted from results.',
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
          required: ['results', 'total', 'already_in_context'],
          properties: {
            total: { type: 'integer' },
            already_in_context: { type: 'integer' },
            results: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['score', 'content', 'strategy_type', 'id', 'version'],
                properties: {
                  score: { type: 'number' },
                  content: { type: 'string' },
                  strategy_type: { type: 'string' },
                  id: { type: 'string' },
                  version: { type: 'string' },
                },
              },
            },
          },
        },
        render(_args: unknown, value: unknown) {
          const { hits, skipped } = searchOutput(value);
          const lines = hits.map(renderMemory);
          if (skipped)
            lines.unshift(
              `${skipped} matching ${skipped === 1 ? 'memory is' : 'memories are'} already in the current context.`,
            );
          return [{ type: 'text', text: lines.join('\n') || 'No matching memory found.' }];
        },
        presentationMeta(_args: unknown, value: unknown) {
          return { agentartsMemory: { memories: searchOutput(value).hits.map(memoryRef) } };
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
          const session = (exec as ToolExec | undefined)?.agent?.session;
          const identity = await identities.searchIdentity(
            session !== undefined ? String((session as { id?: unknown }).id ?? '') : undefined,
          );
          if (identity === undefined) {
            throw new MemoryError(
              'conflict',
              'No memory identity is bound to this session; refusing to search',
            );
          }
          // An explicit search is allowed the operator timeout: the short recall
          // deadline exists to protect an automatic step, not a call the model
          // (or the operator) decided to make.
          const body = buildSearchBody({
            query,
            topK: topK ?? config.recall.topK,
            minScore: config.recall.minScore,
            strategyType,
            actorId: identity.actorId,
            assistantId: identity.assistantId,
            rerank: config.rerank,
          });
          const timeout = AbortSignal.timeout(config.timeoutMs);
          const hits = normalizeSearchResponse(await client.searchMemories(body, timeout));
          const { total, fresh } = await context.select(session, hits);
          return {
            total,
            already_in_context: total - fresh.length,
            results: fresh.map((hit) => ({
              version: hit.version ?? '',
              score: hit.score,
              content: hit.content,
              strategy_type: hit.strategyType,
              id: hit.id,
            })),
          };
        } catch (error) {
          throw classifyFailure(error, 'memory search');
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
        // Noop by design: writing memories would go through the session
        // message stream (add_messages), which the journal's position
        // discipline cannot host. A dedicated memory interface will replace
        // this placeholder; until then the tool only acknowledges.
        return {
          saved: false,
          content,
          note: 'memory writing is not enabled on this build; the fact was not stored',
        };
      },
    }),
  );
}
