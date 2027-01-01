/**
 * The two explicit memory tools. Both are thin: argument coercion and rendering
 * here, the search call goes straight to the shared data-plane client with
 * this layer's own deadline policy (the operator timeout — the model decided
 * to search, unlike the automatic recall step).
 *
 * Cancellation contract: when the host cancelled the run, whatever the
 * transport threw is replaced by the host signal's own reason (or its
 * AbortError), because DSH's pipeline identifies a cancellation by the reason
 * identity or the `AbortError` name — a `MemoryError` name would be
 * misclassified downstream. The operator deadline produces the fixed timeout
 * wording instead. The two are told apart by the actual signal state, never
 * by the thrown error's name.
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
import { renderFragments, renderMemory, type MemoryRef, type RecallContext } from './context.js';
import type { MemoryHit } from './search-shape.js';
import { classifyFailure, MemoryError } from './failure.js';
import { MEMORY_LIMITS, type ResolvedMemoryConfig } from './memory-config.js';
import type { SessionIdentities } from '../shared/identity.js';
import { truncateByCodePoints } from './query.js';
import { SearchCooldown } from './search-throttle.js';
import { assertCurrent, backendOf, createSearch } from './search-run.js';
import { within } from './abort.js';
import type { AgentArtsMemoryClient } from '../shared/agentarts-memory-client.js';
import type { ToolContext, ToolDefinition } from '../types.js';

/**
 * Register one tool and take its disposer into the caller-owned scope stack.
 *
 * `ctx.tools.register()` already hands back an exact disposer. Returning it —
 * instead of owning it with a nested `ctx.effect` — matters: Cordis 4 scopes
 * an effect to the disposer its callback *returns*, so nested `ctx.effect`
 * calls during another effect's execution attach to the plugin fiber and
 * survive that outer effect's disposal, leaking registrations on every
 * settings-driven reconfiguration.
 */
function registerTool(
  ctx: ToolContext,
  stack: Array<() => void>,
  definition: ToolDefinition,
): void {
  const dispose = ctx.tools.register(definition);
  // A registration that does not return a disposer is treated as
  // undisposable: the no-op keeps the teardown loop uniform.
  stack.push(typeof dispose === 'function' ? dispose : () => {});
}

/** Exact names of the memory tools this plugin registers (RFC 0004 origin tracking). */
export const MEMORY_TOOL_NAMES = ['huawei_memory_search', 'huawei_memory_save'] as const;

/** Model-facing search guidance; proactive advice depends on the recall mode. */
const SEARCH_DESCRIPTION =
  'Recall earlier decisions, facts, or preferences from AgentArts. ' +
  'Matches already in context are counted and omitted. ' +
  'On failure, continue without retrying this turn. ' +
  'Mention the search only when the answer depends on it.';

const SEARCH_MODE_GUIDANCE: Record<ResolvedMemoryConfig['recall']['mode'], string> = {
  tool: 'Before asking the user to restate context, search memory first.',
  auto: 'Search only to fill information clearly missing from the current context.',
  off: '',
};

const HISTORY_ROUTING_GUIDANCE =
  'For exact quotes or chronology, use huawei_session_history directly and inspect its result before deciding whether to search memory. ' +
  'To read the source of a memory result, pass its session_id to huawei_session_history when available.';

function searchDescription(
  mode: ResolvedMemoryConfig['recall']['mode'],
  historyAvailable: boolean,
): string {
  return [
    SEARCH_DESCRIPTION,
    ...(historyAvailable ? [HISTORY_ROUTING_GUIDANCE] : []),
    ...(SEARCH_MODE_GUIDANCE[mode] ? [SEARCH_MODE_GUIDANCE[mode]] : []),
  ].join(' ');
}

/** Execution context of a tool call, carrying the current agent session. */
interface ToolExec {
  agent?: { session?: Session };
  /** DSH `ToolRunContext` signal: the host cancelled the tool run. */
  signal?: AbortSignal;
}

/** Validated canonical tool output is the input to both DSH projections. */
function searchOutput(value: unknown): { hits: MemoryHit[]; skipped: number } {
  const result = value as {
    already_in_context: number;
    results: Array<{
      id: string;
      session_id?: string;
      version: string;
      score: number;
      content: string;
      strategy_type: string;
    }>;
  };
  const hits = result.results.map(({ strategy_type, session_id, ...hit }) => ({
    ...hit,
    strategyType: strategy_type,
    ...(session_id !== undefined && { sessionId: session_id }),
  }));
  return { hits, skipped: result.already_in_context };
}

/**
 * The rendered tool text with the positioned refs of every hit line (RFC
 * 0001). `render` and `presentationMeta` both go through here, so the refs
 * always name the same ranges the model actually sees — including the
 * plugin-written "already in context" notice, which never becomes a ref.
 *
 * `dates` carries the record times of one call's original hits onto the refs
 * (`presentation.createdAt`/`updatedAt`), matched by canonical result
 * identity — id, version and content together, so identical text under
 * distinct records never swaps times. Positions and digests stay canonical.
 */
function renderSearchOutput(
  value: unknown,
  dates?: (hit: {
    id: string;
    version?: string;
    content: string;
  }) => Pick<MemoryHit, 'createdAt' | 'updatedAt'> | undefined,
): { text: string; refs: MemoryRef[] } {
  const { hits, skipped } = searchOutput(value);
  // The exact count is the point: "3 matching memories are already in the
  // current context" tells the model the search matched and everything it
  // found is visible, distinct from the no-match text below.
  const notice = skipped
    ? `${skipped} matching ${skipped === 1 ? 'memory is' : 'memories are'} already in the current context.`
    : '';
  if (!hits.length && !notice) return { text: 'No matching memory found.', refs: [] };
  const dated = dates
    ? hits.map((hit) => {
        const times = dates(hit);
        return times ? { ...hit, ...times } : hit;
      })
    : hits;
  return renderFragments(
    notice,
    dated.map((hit) => ({ text: renderMemory(hit, hit.sessionId), hit })),
  );
}

/**
 * @param ctx - Cordis plugin context
 * @param client - the shared AgentArts data-plane client
 * @param config - resolved configuration
 * @param context - shared view of committed recall and search messages
 * @param identities - the plugin's platform-identity policy
 * @param cooldown - the search cooldown shared with the auto-recall lanes
 * @param sessionHistoryAvailable - whether huawei_session_history is registered in this scope
 * @returns one disposer that unregisters everything this call registered —
 *          the caller owns the scope (see {@link registerTool}); a failure
 *          partway through registration rolls back here and throws instead
 */
export function applyTools(
  ctx: ToolContext,
  client: AgentArtsMemoryClient,
  config: ResolvedMemoryConfig,
  context: RecallContext,
  identities: SessionIdentities,
  cooldown: SearchCooldown,
  sessionHistoryAvailable = false,
): () => void {
  const search = createSearch(ctx, client, cooldown, 'memory search');
  /**
   * Record times of one call's original hits, keyed on the exact validated
   * arguments object DSH hands to `execute`. DSH snapshots and deep-freezes a
   * fresh arguments object per invocation (tool pipeline `createExecution`)
   * and passes that same reference to `render` and `presentationMeta`, so the
   * key is unique per call in both the direct and the PTC dispatch path — no
   * cross-call leakage between equal-arguments calls, and an entry cannot
   * outlive its call. Replay (fresh args, or projection from a persisted
   * value alone) misses and falls back to the canonical dateless refs.
   */
  const timesByArgs = new WeakMap<
    object,
    Map<string, Pick<MemoryHit, 'createdAt' | 'updatedAt'>>
  >();
  /** Map a canonical result hit to its original record times, by full identity. */
  const timesFor =
    (args: object) =>
    (hit: {
      id: string;
      version?: string;
      content: string;
    }): Pick<MemoryHit, 'createdAt' | 'updatedAt'> | undefined =>
      timesByArgs.get(args)?.get(JSON.stringify([hit.id, hit.version ?? '', hit.content]));
  const disposers: Array<() => void> = [];
  try {
    registerTool(ctx, disposers, {
      name: 'huawei_memory_search',
      description: searchDescription(config.recall.mode, sessionHistoryAvailable),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            description: 'Short natural-language query for the memory you need.',
          },
          top_k: {
            type: 'integer',
            description: `Maximum results (${MEMORY_LIMITS.topK.min}-${MEMORY_LIMITS.topK.max}, default ${config.recall.topK}).`,
          },
          strategy_type: {
            type: 'string',
            description:
              'Optional memory type: semantic, episodic, user_preference, summary, procedural.',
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
                  session_id: { type: 'string' },
                  version: { type: 'string' },
                },
              },
            },
          },
        },
        render(_args: unknown, value: unknown) {
          // Dates are presentation-only (UI), never model text: the canonical
          // render stays byte-identical whether or not a call's dates exist.
          const { text } = renderSearchOutput(value);
          return [{ type: 'text', text }];
        },
        presentationMeta(args: unknown, value: unknown) {
          // A projection with the call's own arguments object recovers the
          // original hits' record times onto the refs; any other caller —
          // replay, a foreign or re-parsed args object — misses the WeakMap
          // and still gets correct refs, just without times.
          const times =
            args !== null && typeof args === 'object' ? timesFor(args as object) : undefined;
          return { agentartsMemory: { memories: renderSearchOutput(value, times).refs } };
        },
      },
      async execute(args: unknown, exec: unknown) {
        const raw =
          args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : {};
        // The tool shares the auto-recall final length validation (RFC 0003):
        // a blank query is a parameter error; an over-long one is capped by
        // code points, never silently rejected.
        const query = truncateByCodePoints(String(raw.query ?? '').trim());
        if (query === '') throw new Error('query must not be empty');
        // Clamp to the advertised limits: 0, negatives or oversized values
        // would otherwise reach the backend and fail there as a 400.
        const topK = Number.isInteger(raw.top_k)
          ? Math.min(MEMORY_LIMITS.topK.max, Math.max(MEMORY_LIMITS.topK.min, raw.top_k as number))
          : undefined;
        const strategyType = typeof raw.strategy_type === 'string' ? raw.strategy_type : undefined;

        try {
          const execContext = (exec as ToolExec | undefined) ?? {};
          const hostSignal = execContext.signal;
          // The host's cancellation is checked before any identity work and
          // again before results return: a cancelled run reports cancellation,
          // never a memory failure.
          hostSignal?.throwIfAborted();
          const session = execContext.agent?.session;
          const sessionId =
            session !== undefined ? String((session as { id?: unknown }).id ?? '') : undefined;
          // An explicit search is allowed the operator timeout: the short recall
          // deadline exists to protect an automatic step, not a call the model
          // (or the operator) decided to make. The host's cancellation signal
          // joins the deadline, so a cancelled run aborts the network request.
          // Every non-cancellable await below (identity, visibility) is raced
          // against this signal, so a provider that ignores it cannot park the
          // explicit tool either.
          const timeout = hostSignal
            ? AbortSignal.any([hostSignal, AbortSignal.timeout(config.timeoutMs)])
            : AbortSignal.timeout(config.timeoutMs);
          const backend = backendOf(client);
          const identity = await within(identities.searchIdentity(sessionId), timeout);
          if (identity === undefined) {
            throw new MemoryError(
              'conflict',
              'No memory identity is bound to this session; refusing to search',
            );
          }
          const hits = await search(
            identity,
            {
              query,
              topK: topK ?? config.recall.topK,
              minScore: config.recall.minScore,
              strategyType,
              rerank: config.rerank,
            },
            timeout,
            backend,
          );
          timeout.throwIfAborted();
          const { total, fresh } = await within(context.select(session, hits), timeout);
          // The query and the session reads above may span an unbind or a
          // binding change: re-confirm before returning anything. Stale-lane
          // results must not leak into a session another actor now owns —
          // nor into another backend or authentication generation than the
          // ones this call started under.
          if (!(await within(identities.confirmBinding(sessionId, identity), timeout))) {
            throw new MemoryError(
              'conflict',
              'The memory identity of this session changed during the search; refusing to return results',
            );
          }
          timeout.throwIfAborted();
          assertCurrent(client, backend);
          const output = {
            total,
            already_in_context: total - fresh.length,
            results: fresh.map((hit) => ({
              version: hit.version ?? '',
              score: hit.score,
              content: hit.content,
              strategy_type: hit.strategyType,
              id: hit.id,
              ...(hit.sessionId !== undefined && { session_id: hit.sessionId }),
            })),
          };
          // The canonical output carries no record times (its JSON schema
          // forbids extra fields), so the times ride the WeakMap keyed on
          // this call's arguments object for `presentationMeta` to find. The
          // inner key is the JSON [id, version, content] tuple — the full
          // result identity, unambiguous for any field's characters.
          if (args !== null && typeof args === 'object') {
            const times = new Map<string, Pick<MemoryHit, 'createdAt' | 'updatedAt'>>();
            for (const hit of fresh)
              if (hit.createdAt !== undefined || hit.updatedAt !== undefined)
                times.set(JSON.stringify([hit.id, hit.version ?? '', hit.content]), {
                  ...(hit.createdAt !== undefined && { createdAt: hit.createdAt }),
                  ...(hit.updatedAt !== undefined && { updatedAt: hit.updatedAt }),
                });
            timesByArgs.set(args, times);
          }
          return output;
        } catch (error) {
          // The host's cancellation goes back to DSH unchanged — the pipeline
          // recognizes the reason identity or the AbortError name, neither of
          // which the MemoryError translation preserves. Everything else is
          // classified into the stable taxonomy for the model.
          const execContext = (exec as ToolExec | undefined) ?? {};
          if (execContext.signal?.aborted) {
            if (error === execContext.signal.reason) throw error;
            execContext.signal.throwIfAborted();
          }
          throw classifyFailure(error, 'memory search');
        }
      },
    });
    registerTool(ctx, disposers, {
      name: 'huawei_memory_save',
      description:
        'Not available: returns saved: false and stores nothing.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['content'],
        properties: {
          content: {
            type: 'string',
            description: 'Fact to remember, in one or two self-contained sentences.',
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
        return {
          saved: false,
          content,
          note: 'memory writing is not enabled on this build; the fact was not stored',
        };
      },
    });
  } catch (error) {
    // A registration that throws after another succeeded must not leak it:
    // the array-literal shape used to drop the first disposer on the second
    // registration's failure. Roll back in reverse and rethrow.
    for (const dispose of disposers.reverse()) dispose();
    throw error;
  }

  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}
