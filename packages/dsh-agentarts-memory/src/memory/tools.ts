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
import { classifyFailure, MemoryError } from './failure.js';
import { MEMORY_LIMITS, type ResolvedMemoryConfig } from './memory-config.js';
import type { SessionIdentities } from '../shared/identity.js';
import { buildSearchBody, normalizeSearchResponse } from './search-shape.js';
import { truncateByCodePoints } from './query.js';
import { SearchCooldown } from './search-throttle.js';
import { createDiagnosticLogger } from './log.js';
import { within } from './abort.js';
import { AgentArtsMemoryClient } from '../shared/agentarts-memory-client.js';
import type { ToolContext } from '../types.js';

/**
 * Take one registration's disposer into the caller-owned recall scope.
 *
 * `ctx.tools.register()` already hands back an exact disposer. Returning it —
 * instead of owning it with a nested `ctx.effect` — matters: Cordis 4 scopes
 * an effect to the disposer its callback *returns*, so nested `ctx.effect`
 * calls during another effect's execution attach to the plugin fiber and
 * survive that outer effect's disposal, leaking registrations on every
 * settings-driven reconfiguration.
 *
 * @param register - performs the registration
 * @returns the registration's disposer, never null
 */
function take(register: () => unknown): () => void {
  const dispose = register();
  return typeof dispose === 'function' ? (dispose as () => void) : () => {};
}

/** Exact names of the memory tools this plugin registers (RFC 0004 origin tracking). */
export const MEMORY_TOOL_NAMES = ['huawei_memory_search', 'huawei_memory_save'] as const;

/** Tool guidance appended to the system prompt when the tools are on. */
export const TOOLS_PROMPT = [
  'huawei_memory_search searches a shared cloud long-term memory (Huawei Cloud AgentArts) by meaning.',
  'Search before asking the user to repeat context. Memories already in context are counted but omitted.',
  'If the search fails, continue with what you already have instead of retrying it in the same turn.',
  'Mention the memory lookup briefly only when the user explicitly depends on its result.',
  'huawei_memory_save returns saved: false. Do not use it to store memories.',
].join(' ');

/** Execution context of a tool call, carrying the current agent session. */
interface ToolExec {
  agent?: { session?: Session };
  /** DSH `ToolRunContext` signal: the host cancelled the tool run. */
  signal?: AbortSignal;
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
 * The rendered tool text with the positioned refs of every hit line (RFC
 * 0001). `render` and `presentationMeta` both go through here, so the refs
 * always name the same ranges the model actually sees — including the
 * plugin-written "already in context" notice, which never becomes a ref.
 */
function renderSearchOutput(value: unknown): { text: string; refs: MemoryRef[] } {
  const { hits, skipped } = searchOutput(value);
  const notice = skipped
    ? `${skipped} matching ${skipped === 1 ? 'memory is' : 'memories are'} already in the current context.`
    : '';
  if (!hits.length && !notice) return { text: 'No matching memory found.', refs: [] };
  return renderFragments(
    notice,
    hits.map((hit) => ({ text: renderMemory(hit), hit })),
  );
}

/**
 * @param ctx - Cordis plugin context
 * @param client - the shared AgentArts data-plane client
 * @param config - resolved configuration
 * @param context - shared view of committed recall and search messages
 * @param identities - the plugin's platform-identity policy
 * @param cooldown - the search cooldown shared with the auto-recall lanes
 * @returns one disposer that unregisters everything this call registered,
 *          in reverse order — the caller owns the scope (see {@link take})
 */
export function applyTools(
  ctx: ToolContext,
  client: AgentArtsMemoryClient,
  config: ResolvedMemoryConfig,
  context: RecallContext,
  identities: SessionIdentities,
  cooldown: SearchCooldown,
): () => void {
  const diagnostics = createDiagnosticLogger(ctx, 'dsh-agentarts-memory');
  const disposers: Array<() => void> = [
    take(() =>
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
          const { text } = renderSearchOutput(value);
          return [{ type: 'text', text }];
        },
        presentationMeta(_args: unknown, value: unknown) {
          return { agentartsMemory: { memories: renderSearchOutput(value).refs } };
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
          ? Math.min(
              MEMORY_LIMITS.topK.max,
              Math.max(MEMORY_LIMITS.topK.min, raw.top_k as number),
            )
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
          const identity = await within(identities.searchIdentity(sessionId), timeout);
          if (identity === undefined) {
            throw new MemoryError(
              'conflict',
              'No memory identity is bound to this session; refusing to search',
            );
          }
          // One backend snapshot for the whole call: the cooldown scope and
          // the request target both refer to this namespace.
          const target = client.currentTarget();
          const namespace = AgentArtsMemoryClient.namespaceOf(target);
          const admission = cooldown.acquire(namespace, identity);
          if (!admission.ok) {
            // The skip keeps the category that parked the scope (429 stays
            // rate_limited, a 5xx stays server): a paused 5xx is not reported
            // to the model as a rate limit.
            throw new MemoryError(
              admission.code,
              'memory search is paused briefly after a recent failure; continue with current context and retry later',
            );
          }
          // The admission's lifetime is exactly one HTTP attempt: it is
          // reported at the first outcome and again (idempotently) in the
          // finally, so an interrupt, a post-HTTP throw or an await that
          // never settles can never strand the probe.
          let reported = false;
          const settle = (outcome: Parameters<typeof admission.report>[0]) => {
            if (reported) return;
            reported = true;
            admission.report(outcome);
          };
          try {
            const body = buildSearchBody({
              query,
              topK: topK ?? config.recall.topK,
              minScore: config.recall.minScore,
              strategyType,
              actorId: identity.actorId,
              assistantId: identity.assistantId,
              rerank: config.rerank,
            });
            let payload: unknown;
            try {
              // Same race as the recall lane: the client forwards the signal
              // into fetch, but the credential await in front of the wire may
              // ignore it and never settle — the race guarantees the finally
              // below runs, so this admission can never strand the probe.
              payload = await within(client.searchMemories(body, timeout, target), timeout);
            } catch (error) {
              // Cancellation is decided by the actual signal state, not the
              // error name: a host `controller.abort(new Error(...))` (reason
              // identity, nameless) and an operator deadline (TimeoutError
              // name on a signal that did not abort) must not be confused
              // with a network failure or with each other.
              if (timeout.aborted) {
                const failure = classifyFailure(error, 'memory search');
                settle({ kind: 'cancelled' });
                if (hostSignal?.aborted) {
                  // The host cancelled the run: hand the cancellation back
                  // exactly as DSH raised it — its pipeline identifies a
                  // cancellation by the reason identity or the AbortError
                  // name, neither of which a MemoryError carries.
                  hostSignal.throwIfAborted();
                  throw failure;
                }
                // The operator deadline fired: safe, fixed timeout wording.
                throw new MemoryError('timeout', 'memory search timed out');
              }
              const failure = classifyFailure(error, 'memory search');
              settle({
                kind: 'failure',
                code: failure.code,
                ...(failure.retryAt !== undefined && { retryAt: failure.retryAt }),
              });
              diagnostics.warn(
                `memory search failed: category=${failure.code}` +
                  (failure.status !== undefined ? ` status=${failure.status}` : '') +
                  (failure.backendCode !== undefined ? ` code=${failure.backendCode}` : ''),
              );
              throw failure;
            }
            // The HTTP attempt succeeded: free the probe now, before the
            // local context/identity work, so a slow or failing post-HTTP
            // await never keeps the scope occupied.
            settle({ kind: 'success' });
            if (hostSignal?.aborted) hostSignal.throwIfAborted();
            const hits = normalizeSearchResponse(payload);
            const { total, fresh } = await within(context.select(session, hits), timeout);
            // The query and the session reads above may span an unbind or a
            // binding change: re-confirm before returning anything. Stale-lane
            // results must not leak into a session another actor now owns.
            if (!(await within(identities.confirmBinding(sessionId, identity), timeout))) {
              throw new MemoryError(
                'conflict',
                'The memory identity of this session changed during the search; refusing to return results',
              );
            }
            if (hostSignal?.aborted) hostSignal.throwIfAborted();
            // The backend the results came from must still be current: an
            // operator hot-switch during the search must not hand the old
            // space's data to the model under the new namespace.
            const current = client.currentTarget();
            if (
              current.endpoint.origin !== target.endpoint.origin ||
              current.space !== target.space
            ) {
              throw new MemoryError(
                'conflict',
                'The memory backend was switched during the search; refusing to return results',
              );
            }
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
          } finally {
            // Every exit reports: a synchronous throw, an interrupt between
            // awaits, or an abort after the work resolved. `report` is
            // idempotent, so this never double-applies an outcome.
            settle({ kind: 'cancelled' });
          }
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
      }),
    ),
    take(() =>
      ctx.tools.register({
        name: 'huawei_memory_save',
        description:
          'Memory saving is unavailable. This tool returns saved: false and does not store the supplied text.',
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
          return {
            saved: false,
            content,
            note: 'memory writing is not enabled on this build; the fact was not stored',
          };
        },
      }),
    ),
  ];

  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}
