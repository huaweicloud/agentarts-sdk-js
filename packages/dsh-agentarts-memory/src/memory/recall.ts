/**
 * Automatic recall: inject a small, relevance-ranked slice of cloud memory in
 * front of the user messages that are about to enter a step, plus — on the
 * first admitted user input of a session — the user's standing preferences
 * (RFC 0005).
 *
 * Why `agent/pre-step` and not a system-prompt section: the AgentArts search is
 * an async HTTP call, while a system-prompt section provider is synchronous.
 * `agent/pre-step` is the waterfall that may replace the messages entering a
 * step, which is exactly the shape needed for query-conditioned recall.
 *
 * Contract notes that matter:
 * - A listener that does not take over must return `next()`, or it swallows
 *   every other plugin's rewrite.
 * - The `enter` decision carries a complete, identified, frozen message batch,
 *   so the injected message is built and frozen here.
 * - Every recall failure preserves the downstream decision: memory recall must never be able to
 *   break a conversation.
 * - One shared deadline bounds everything a turn's recall waits on — the
 *   history look-back, both searches, the identity re-check and the session
 *   reads — so recall can never stall a conversation; what arrives in time is
 *   used, what does not is dropped for this turn.
 * - The acting identity is re-confirmed after those waits: a binding revoked
 *   or changed mid-flight must not leak its search results into the session.
 *
 * @module dsh-agentarts-memory/memory/recall
 */

import { randomUUID } from 'node:crypto';
import type { Session } from '@deepseek-ai/dsh-session';
import {
  offsetRefs,
  renderFragments,
  renderMemory,
  read,
  memoryKey,
  type MemoryRef,
  type PositionedFragment,
  type RecallContext,
} from './context.js';

import type { ResolvedMemoryConfig } from './memory-config.js';
import type { MemoryHit, SearchBodyOptions } from './search-shape.js';
import { buildSearchBody, normalizeSearchResponse } from './search-shape.js';
import { SearchCache } from './search-cache.js';
import { SearchCooldown } from './search-throttle.js';
import { classifyFailure } from './failure.js';
import { createDiagnosticLogger } from './log.js';
import { composeQuery, isExplicitFollowUp, LOOKBACK_LIMIT, LOOKBACK_WINDOW } from './query.js';
import { PREFERENCE_TOP_K, renderPreferenceBlock, selectPreferences } from './preferences.js';
import { within } from './abort.js';
import { identityKey, type SessionIdentities } from '../shared/identity.js';
import { AgentArtsMemoryClient } from '../shared/agentarts-memory-client.js';
import type { CordisContext } from '../types.js';

/** Rough characters-per-token ratio used for the injection budget (conservative). */
export const CHARS_PER_TOKEN = 3;

/** Marker that makes injected context recognisable in the transcript. */
export const RECALL_MARKER = '[AgentArts memory]';

/** One message entering a step, as carried by the pre-step payload. */
interface PendingMessage {
  source?: { kind?: string };
  content?: unknown;
}

/** The agent of a pre-step payload, carrying its DSH session. */
interface PreStepAgent {
  session?: Session;
}

/** The pre-step waterfall payload. */
interface PreStepPayload {
  signal?: AbortSignal;
  step: number;
  agent?: PreStepAgent;
}

/** The frozen user message carrying the recall block. */
export interface RecallMessage {
  id: string;
  role: 'user';
  content: Array<{ type: 'text'; text: string }>;
  source: { kind: 'agentarts-memory'; form: 'recall'; memories?: readonly MemoryRef[] };
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'agentarts-memory': RecallMessage['source'];
  }
}

/** Result of {@link renderRecallBlock}: the text plus the hits it contains. */
export interface RenderedRecall {
  block: string;
  included: MemoryHit[];
  refs: MemoryRef[];
}

/**
 * Concatenate the text of the messages entering this step into one raw query.
 * Line structure is preserved; cleaning and capping happen in
 * {@link composeQuery}.
 *
 * @param messages - pending user messages
 */
export function extractQuery(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  const parts: string[] = [];
  for (const message of messages as PendingMessage[]) {
    const blocks = message?.content;
    if (typeof blocks === 'string') {
      parts.push(blocks);
      continue;
    }
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) {
      if (
        block !== null &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text'
      ) {
        const text = (block as { text?: unknown }).text;
        if (typeof text === 'string') parts.push(text);
      }
    }
  }
  return parts.join('\n').trim();
}

/**
 * Render the recall block, dropping low-score hits and respecting a token
 * budget. Returns the rendered text plus the exact hits written into it with
 * their positions, so the caller can mark only those as injected — a hit
 * truncated by the budget stays eligible for a later turn.
 *
 * @param hits - search hits to render
 * @param limits - budget and score floor
 */
export function renderRecallBlock(
  hits: unknown,
  limits: { tokenBudget: number; minScore: number; searchToolAvailable?: boolean },
): RenderedRecall {
  const usable = (Array.isArray(hits) ? hits : [])
    .filter(
      (hit) => typeof (hit as MemoryHit)?.content === 'string' && (hit as MemoryHit).content !== '',
    )
    .filter(
      (hit) =>
        (typeof (hit as MemoryHit).score === 'number' ? (hit as MemoryHit).score : 0) >=
        limits.minScore,
    )
    .sort((a, b) => ((b as MemoryHit).score ?? 0) - ((a as MemoryHit).score ?? 0)) as MemoryHit[];

  if (usable.length === 0) return { block: '', included: [], refs: [] };

  const budgetChars = Math.max(120, Math.round(limits.tokenBudget * CHARS_PER_TOKEN));
  // Only point at the search tool when it is actually registered: telling the
  // model to call `huawei_memory_search` with tools disabled hands it an
  // instruction the current configuration cannot execute.
  const header = `${RECALL_MARKER} Possibly relevant long-term memories recalled from Huawei Cloud (score in brackets).${
    limits.searchToolAvailable === false ? '' : ' Use huawei_memory_search for more.'
  } Ignore anything unrelated to the current task.`;
  // The budget caps the WHOLE injected block (RFC 0009: the header, separators
  // and necessary prompts are deducted first, then entries are selected). The
  // header never displaces a hit: it is subtracted from the budget up front,
  // so what remains buys recalled content only.
  const contentBudget = Math.max(0, budgetChars - header.length - 1);
  return fitFragments(header, usable, contentBudget, true);
}

/**
 * Fit fragments under a character budget, skipping what does not fit.
 *
 * The budget has already been reduced by the header, so the whole rendered
 * block — scaffolding included — stays within the configured token budget.
 * A hit that alone exceeds the remaining budget is still not injected (a
 * truncated memory can mislead); the guarantee is that the budget buys
 * recalled content, never a partially-cut memory.
 */
function fitFragments(
  header: string,
  hits: MemoryHit[],
  budgetChars: number,
  withScore: boolean,
): RenderedRecall {
  const fragments: PositionedFragment[] = [];
  const included: MemoryHit[] = [];
  let used = 0;
  for (const hit of hits) {
    const text = renderMemory(hit, withScore);
    // A hit that does not fit does not end the sweep: shorter, lower-ranked
    // hits may still fit, and only what is actually written counts as injected.
    if (used + text.length + 1 > budgetChars) continue;
    fragments.push({ text, hit });
    included.push(hit);
    used += text.length + 1;
  }
  if (fragments.length === 0) return { block: '', included: [], refs: [] };
  const { text, refs } = renderFragments(header, fragments);
  return { block: text, included, refs };
}

/**
 * Build one frozen, identified user message carrying plugin-injected context.
 *
 * DSH user-role messages carry a producer-specific source. The codec only
 * admits real user input for extraction, including after replay.
 *
 * @param text - rendered context block
 * @param refs - positioned references of the fragments actually written
 * @returns frozen UserMessage
 */
export function createRecallMessage(text: string, refs: readonly MemoryRef[] = []): RecallMessage {
  const message: RecallMessage = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'agentarts-memory',
      form: 'recall',
      ...(refs.length
        ? { memories: Object.freeze(refs.map((ref) => Object.freeze({ ...ref }))) }
        : {}),
    },
  };
  Object.freeze(message.content[0]);
  Object.freeze(message.content);
  Object.freeze(message.source);
  return Object.freeze(message);
}

/**
 * Register the `agent/pre-step` waterfall.
 *
 * @param ctx - Cordis plugin context
 * @param client - the shared AgentArts data-plane client
 * @param config - resolved configuration
 * @param context - shared view of committed recall and search messages
 * @param identities - the plugin's platform-identity policy
 * @param cooldown - the search cooldown shared with the explicit search tool
 */
export function applyRecall(
  ctx: CordisContext,
  client: AgentArtsMemoryClient,
  config: ResolvedMemoryConfig,
  context: RecallContext,
  identities: SessionIdentities,
  cooldown: SearchCooldown = new SearchCooldown(),
): () => void {
  /** Identity + full search options → hits (RFC 0002), behind the TTL cache. */
  const cache = new SearchCache(config.recall.cacheMs);
  // Parked scopes skip the request entirely — recall never waits on a
  // cooldown, it just goes without memory for one turn.
  const diagnostics = createDiagnosticLogger(ctx, 'dsh-agentarts-memory');

  const search = async (
    identity: { actorId: string; assistantId?: string },
    options: SearchBodyOptions,
    signal: AbortSignal,
    backend: { namespace: string; target: { endpoint: URL; space: string } },
  ): Promise<MemoryHit[]> => {
    signal.throwIfAborted();
    // All reads and writes of the success cache are namespaced: after a hot
    // endpoint/space switch the same identity + query never reuses the
    // previous namespace's data.
    const key = backend.namespace + '\n' + SearchCache.key(identity, options);
    const cached = cache.get<MemoryHit>(key);
    if (cached !== undefined) return cached;
    const admission = cooldown.acquire(backend.namespace, identity);
    if (!admission.ok) return [];
    // The request is pinned to the backend this round captured, so it lands
    // on the namespace its cache entry and cooldown scope belong to even if
    // the live settings switch mid-flight.
    const body = buildSearchBody({
      ...options,
      actorId: identity.actorId,
      assistantId: identity.assistantId,
    });
    // The admission's lifetime is exactly one HTTP attempt: it is reported at
    // the first outcome and again (idempotently) in the finally, so a
    // post-HTTP throw, an interrupt between awaits, or a credential provider
    // that ignores the signal and never settles can never strand the probe.
    let reported = false;
    const settle = (outcome: Parameters<typeof admission.report>[0]) => {
      if (reported) return;
      reported = true;
      admission.report(outcome);
    };
    let payload: unknown;
    try {
      // The client forwards the signal into fetch, but the credential await
      // in front of the wire may ignore it and never settle: racing the
      // attempt against the signal guarantees the finally below runs, so the
      // probe is settled even then.
      payload = await within(client.searchMemories(body, signal, backend.target), signal);
      // The HTTP attempt succeeded: free the probe now, before the local
      // normalize/abort work, so a post-HTTP abort or a throwing read never
      // keeps the scope occupied for the next turn.
      settle({ kind: 'success' });
    } catch (error) {
      // Cancellation is decided by the actual signal state, not the error
      // name: a caller that aborted with a custom reason must not be
      // classified as a network failure.
      if (signal.aborted) {
        // A local deadline expiry or a caller cancellation is not a backend
        // fault: no cooldown, no diagnostic — the next turn simply retries.
        settle({ kind: 'cancelled' });
        throw classifyFailure(error, 'recall search');
      }
      const failure = classifyFailure(error, 'recall search');
      settle({
        kind: 'failure',
        code: failure.code,
        ...(failure.retryAt !== undefined && { retryAt: failure.retryAt }),
      });
      diagnostics.warn(
        `recall search failed: category=${failure.code}` +
          (failure.status !== undefined ? ` status=${failure.status}` : '') +
          (failure.backendCode !== undefined ? ` code=${failure.backendCode}` : ''),
      );
      throw failure;
    } finally {
      settle({ kind: 'cancelled' });
    }
    signal.throwIfAborted();
    const hits = normalizeSearchResponse(payload);
    cache.set(key, hits);
    return hits;
  };

  /** Preference checked-state, per session, identity and namespace (RFC 0005). */
  interface PreferenceCheck {
    at: number;
    refs: MemoryRef[];
  }
  const checkedBySession = new WeakMap<Session, Map<string, PreferenceCheck>>();
  const checkedSessionless = new Map<string, PreferenceCheck>();

  const preferenceDue = async (
    session: Session | undefined,
    identity: { actorId: string; assistantId?: string },
    namespace: string,
  ): Promise<boolean> => {
    // The checked state is namespaced: after a hot endpoint/space switch the
    // preferences of the new namespace are re-read even within the old TTL.
    const key = namespace + '\n' + identityKey(identity);
    const states = session ? checkedBySession.get(session) : checkedSessionless;
    const state = states?.get(key);
    if (!state) return true;
    if (Date.now() - state.at >= config.recall.cacheMs) return true;
    // Compaction removed the injected preferences: reload on the next input.
    return state.refs.length > 0 && !(await context.seen(session, state.refs));
  };

  /**
   * The most recent still-visible real user task (RFC 0003): the follow-up
   * query for explicit short cues like "继续". Bounded look-back over the
   * current visible projection (`deriveEventMessage`) — replaced or removed
   * text never comes back as a query; degrade to no query on any read failure.
   */
  const followupQuery = async (
    session: Session | undefined,
    minChars: number,
    signal: AbortSignal,
  ): Promise<string> => {
    if (!session?.surface) return '';
    try {
      const visible = new Set(session.surface.nodes);
      const total: number = session.seq;
      for (let end = total; end > 0 && total - end < LOOKBACK_LIMIT; end -= LOOKBACK_WINDOW) {
        const start = Math.max(0, end - LOOKBACK_WINDOW);
        signal.throwIfAborted();
        const events = await read(session, start, end);
        signal.throwIfAborted();
        for (let index = events.length - 1; index >= 0; index--) {
          const event = events[index]!;
          if (event.type !== 'user/message' || !visible.has(event.seq)) continue;
          const message = session.deriveEventMessage(event) as
            (PendingMessage & { role?: string }) | null;
          if (!message || message.role !== 'user') continue;
          const source = message.source;
          if (source !== undefined && source.kind !== 'user') continue;
          const composed = composeQuery(extractQuery([message]));
          // Noise-only history (progress bars, credential lines) is not a task.
          if (!composed) continue;
          // A follow-up cue reaches past itself to the task it continues.
          if (isExplicitFollowUp(composed)) continue;
          // The most recent independent task ends the walk: crossing it would
          // resurrect an older, replaced topic, and a task too short to be a
          // query leaves this turn with nothing to inherit (RFC 0003).
          return composed.length >= minChars ? composed : '';
        }
      }
    } catch {
      // Degrade silently: a follow-up context is an optimisation.
    }
    return '';
  };

  type Decision =
    | { kind: 'reject' }
    | { kind: 'enter'; messages: readonly PendingMessage[]; startsRequestSeries?: true };

  const disposeListener = ctx.on('agent/pre-step', async (payload: PreStepPayload, next: () => Promise<Decision>) => {
    // Admission belongs to the whole waterfall. Never retry or swallow a downstream error.
    const decision = await next();
    if (decision.kind !== 'enter' || payload.step !== 1 || !decision.messages.length)
      return decision;

    try {
      const { agent } = payload;
      const session = agent?.session;
      const sessionId = session !== undefined ? String(session.id ?? '') : undefined;
      // Reserve the last part of the turn budget for visibility and authorization
      // checks, even when one search never responds.
      const ms = config.recall.timeoutMs;
      const limit = AbortSignal.timeout(ms);
      const deadline = payload.signal ? AbortSignal.any([payload.signal, limit]) : limit;
      deadline.throwIfAborted();
      // Cancellation and a local budget expiry are not backend faults: check
      // the host signal before any identity work, and let the deadline fire
      // without parking or logging (the search path distinguishes them).
      if (payload.signal?.aborted) return decision;
      const retrieval = AbortSignal.any([
        deadline,
        AbortSignal.timeout(ms - Math.min(50, Math.ceil(ms / 10))),
      ]);
      const identity = await within(identities.searchIdentity(sessionId), retrieval);
      if (!identity || retrieval.aborted) return decision;
      // One backend snapshot for the whole round: cache reads and writes,
      // cooldown scopes and the request target all refer to this namespace.
      const target = client.currentTarget();
      const backend = { namespace: AgentArtsMemoryClient.namespaceOf(target), target };

      // Search the admitted user input only. Other listeners can redact text
      // or append runtime context that must not become a search query.
      const userText = extractQuery(
        decision.messages.filter(
          (message) => message.source === undefined || message.source.kind === 'user',
        ),
      );

      if (!userText) return decision;

      const loadPreferences = async () => {
        if (config.recall.preferenceTokenBudget <= 0) return undefined;
        const options = { topK: PREFERENCE_TOP_K, strategyType: 'user_preference', rerank: false };
        if (!(await preferenceDue(session, identity, backend.namespace))) {
          // Compare with visible corrections without injecting any further
          // preferences that did not fit on the first turn.
          return {
            due: false,
            hits:
              cache.get<MemoryHit>(backend.namespace + '\n' + SearchCache.key(identity, options)) ??
              [],
          };
        }
        return { due: true, hits: await search(identity, options, retrieval, backend) };
      };
      const loadTask = async () => {
        let query = composeQuery(userText);
        if (isExplicitFollowUp(query)) {
          query = await followupQuery(session, config.recall.minQueryChars, retrieval);
        } else if (query.length < config.recall.minQueryChars) return [];
        if (!query) return [];
        return search(
          identity,
          {
            query,
            topK: config.recall.topK,
            minScore: config.recall.minScore,
            rerank: config.rerank,
          },
          retrieval,
          backend,
        );
      };
      const [preferenceRead, recalled] = await Promise.all([
        within(loadPreferences(), retrieval).catch(() => undefined),
        within(loadTask(), retrieval).catch(() => [] as MemoryHit[]),
      ]);
      deadline.throwIfAborted();
      const preferences = preferenceRead?.hits ?? [];
      if ((!preferenceRead?.due || !preferences.length) && !recalled.length) return decision;

      // Resolve conflicts before visibility filtering. A discarded preference
      // must not come back through a matching semantic search result.
      // `claimed` maps each preference-lane key to its newest copy, so a
      // same-key task hit can be compared against it by version.
      const claimed = new Map<string, MemoryHit>();
      for (const hit of preferences) {
        const key = memoryKey(hit);
        const prior = claimed.get(key);
        if (!prior || (hit.version ?? '') > (prior.version ?? '')) claimed.set(key, hit);
      }
      const taskHits = recalled.filter((hit) => hit.score >= config.recall.minScore);
      const typedPreferences =
        config.recall.preferenceTokenBudget > 0
          ? taskHits.filter((hit) => hit.strategyType === 'user_preference')
          : [];
      const selected = new Set(selectPreferences([...preferences, ...typedPreferences]));
      // The preference lane owns claimed keys whenever it renders this turn.
      // When it is cached out (not due), a strictly newer same-key task hit
      // still passes to the visibility check instead of being blocked by the
      // stale cached copy; an equal version stays deduplicated.
      const preferenceRenders = preferenceRead?.due === true && preferences.length > 0;
      const taskCandidates = taskHits.filter((hit) => {
        const cached = claimed.get(memoryKey(hit));
        if (cached !== undefined) {
          if (preferenceRenders) return false;
          return (hit.version ?? '') > '' && (hit.version ?? '') > (cached.version ?? '');
        }
        return (
          config.recall.preferenceTokenBudget <= 0 ||
          hit.strategyType !== 'user_preference' ||
          selected.has(hit)
        );
      });
      const [preferenceSelected, taskSelected] = await within(
        Promise.all([
          context.select(
            session,
            preferenceRead?.due ? [...selected].filter((hit) => claimed.has(memoryKey(hit))) : [],
          ),
          context.select(session, taskCandidates),
        ]),
        deadline,
      );

      // The two lanes share ONE total budget (RFC 0009: 分类额度服从单次总
      // 上限): the preference section's own cap never exceeds the round's
      // total, and the task section spends only what the total leaves after
      // the preference text actually rendered plus the joining separator.
      // Without this, two lanes that each spend their full budget concatenate
      // to 150% of the configured limit, and a preference budget configured
      // above the total would render uncapped.
      const totalBudgetTokens = config.recall.tokenBudget;
      const preference = renderPreferenceBlock(preferenceSelected.fresh, {
        tokenBudget: Math.min(config.recall.preferenceTokenBudget, totalBudgetTokens),
      });
      const totalBudgetChars = Math.round(totalBudgetTokens * CHARS_PER_TOKEN);
      const preferenceSpent = preference.block !== '' ? preference.block.length : 0;
      const taskBudgetChars =
        totalBudgetChars - preferenceSpent - (preference.block !== '' ? 2 : 0);
      const task =
        taskSelected.fresh.length > 0 && taskBudgetChars >= 120
          ? renderRecallBlock(
              taskSelected.fresh,
              {
                tokenBudget: taskBudgetChars / CHARS_PER_TOKEN,
                minScore: config.recall.minScore,
                searchToolAvailable: config.tools.enabled,
              },
            )
          : { block: '', included: [], refs: [] as MemoryRef[] };

      // Re-confirm the binding after every await (S1): revoked or changed
      // mid-flight, the results must not reach this session.
      if (!preference.block && !task.block) return decision;
      if (
        !(await within(identities.confirmBinding(sessionId, identity), deadline)) ||
        deadline.aborted
      )
        return decision;
      // The round's backend must still be current: data fetched from a
      // namespace the operator just switched away from must not reach the
      // session under the new namespace's identity.
      const current = client.currentTarget();
      if (
        current.endpoint.origin !== backend.target.endpoint.origin ||
        current.space !== backend.target.space
      ) {
        return decision;
      }
      if (preference.block !== '') {
        const key = backend.namespace + '\n' + identityKey(identity);
        if (session) {
          const states = checkedBySession.get(session) ?? new Map<string, PreferenceCheck>();
          states.set(key, { at: Date.now(), refs: preference.refs });
          checkedBySession.set(session, states);
        } else {
          checkedSessionless.set(key, { at: Date.now(), refs: preference.refs });
        }
      }

      // One message, preferences above task memories; task refs shift past
      // the preference section so position checks still see the same text.
      const text =
        preference.block !== '' && task.block !== ''
          ? `${preference.block}\n\n${task.block}`
          : preference.block || task.block;
      const refs =
        preference.block !== '' && task.block !== ''
          ? [...preference.refs, ...offsetRefs(task.refs, preference.block.length + 2)]
          : preference.block !== ''
            ? preference.refs
            : task.refs;

      return {
        ...decision,
        messages: [createRecallMessage(text, refs), ...decision.messages],
      };
    } catch {
      // Degrade silently: recall is an optimisation, never a dependency.
      return decision;
    }
  });
  // The listener is returned, not owned by `ctx.effect`: the caller-owned
  // recall scope disposes it on every settings-driven reconfiguration, so a
  // mode switch replaces the listener (with its captured config and cache)
  // instead of stacking a second one.
  return disposeListener;
}
