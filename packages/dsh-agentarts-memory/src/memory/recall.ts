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
  type MemoryRef,
  type PositionedFragment,
  type RecallContext,
} from './context.js';

import type { ResolvedMemoryConfig } from './memory-config.js';
import type { MemoryHit, SearchBodyOptions } from './search-shape.js';
import { buildSearchBody, normalizedContent, normalizeSearchResponse } from './search-shape.js';
import { composeQuery, LOOKBACK_LIMIT, LOOKBACK_WINDOW } from './query.js';
import type { SessionIdentities } from '../shared/identity.js';
import type { AgentArtsMemoryClient } from '../shared/agentarts-memory-client.js';
import type { CordisContext } from '../types.js';

/** Rough characters-per-token ratio used for the injection budget (conservative). */
export const CHARS_PER_TOKEN = 3;

/** Marker that makes injected context recognisable in the transcript. */
export const RECALL_MARKER = '[AgentArts memory]';

/** Candidates the preference read asks the service for (RFC 0005). */
const PREFERENCE_TOP_K = 10;

/** Header of the standing-preferences section of an injected message. */
const PREFERENCE_HEADER =
  'Standing user preferences recalled from long-term memory. ' +
  'Apply them unless the user says otherwise in this turn.';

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
  return fitFragments(header, usable, budgetChars, true);
}

/** Fit fragments under a character budget, skipping what does not fit. */
function fitFragments(
  header: string,
  hits: MemoryHit[],
  budgetChars: number,
  withScore: boolean,
): RenderedRecall {
  const fragments: PositionedFragment[] = [];
  const included: MemoryHit[] = [];
  let used = header.length;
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

/** Bound on the pairwise conflict scan: beyond this, texts are not compared. */
const CONFLICT_SCAN_UNITS = 300;

/** Code-point Levenshtein distance with two rows. */
function editDistance(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  if (!left.length) return right.length;
  if (!right.length) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const current = [i, ...Array<number>(right.length).fill(0)];
    for (let j = 1; j <= right.length; j++) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length]!;
}

/**
 * Whether two preference texts read as the same requirement with a different
 * value — "回复用中文" vs "回复用英文" is one substitution in an otherwise
 * identical string. Shared boilerplate with different structure (different
 * lengths or many edits) does not count.
 */
function contradictory(a: string, b: string): boolean {
  const left = normalizedContent(a);
  const right = normalizedContent(b);
  if (left === right) return false;
  const unitsA = [...left].length;
  const unitsB = [...right].length;
  if (unitsA > CONFLICT_SCAN_UNITS || unitsB > CONFLICT_SCAN_UNITS) return false;
  const longer = Math.max(unitsA, unitsB);
  if (Math.min(unitsA, unitsB) / longer < 0.75) return false;
  return editDistance(left, right) / longer <= 0.2;
}

/**
 * Select preference candidates from a condition-only search (RFC 0005): no
 * vector score is trusted, so the order is applicability by recency — newest
 * trusted update time first — with score only as a stable tie-breaker.
 * Candidates without a trusted time that near-duplicate each other are read as
 * contradictory leftovers and both dropped.
 *
 * @param hits - the raw preference hits
 * @returns the selected candidates, best first
 */
export function selectPreferences(hits: unknown): MemoryHit[] {
  const usable = (Array.isArray(hits) ? hits : []).filter(
    (hit) =>
      typeof (hit as MemoryHit)?.content === 'string' &&
      (hit as MemoryHit).content.trim() !== '' &&
      ((hit as MemoryHit).strategyType === '' ||
        (hit as MemoryHit).strategyType === 'user_preference'),
  ) as MemoryHit[];
  const byKey = new Map<string, MemoryHit>();
  for (const hit of usable) {
    const key = hit.id ? 'id:' + hit.id : 'text:' + normalizedContent(hit.content);
    const prior = byKey.get(key);
    if (!prior || (hit.version ?? '') > (prior.version ?? '')) byKey.set(key, hit);
  }
  // Two records can carry the same preference text under different ids (for
  // example after a re-extraction): the newest rendering wins, once.
  const byContent = new Map<string, MemoryHit>();
  for (const hit of byKey.values()) {
    const key = normalizedContent(hit.content);
    const prior = byContent.get(key);
    if (!prior || (hit.version ?? '') > (prior.version ?? '')) byContent.set(key, hit);
  }
  const candidates = [...byContent.values()];
  const conflicted = new Set<MemoryHit>();
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i]!;
      const b = candidates[j]!;
      if (!contradictory(a.content, b.content)) continue;
      if (a.version !== undefined && b.version !== undefined) {
        // Both carry a trusted time: the newer one wins, the older is dropped.
        conflicted.add((a.version ?? '') >= (b.version ?? '') ? b : a);
      } else {
        // No trusted time to order by: omit the conflicting pair entirely.
        conflicted.add(a);
        conflicted.add(b);
      }
    }
  }
  return candidates
    .filter((hit) => !conflicted.has(hit))
    .sort((a, b) => {
      const av = a.version ?? '';
      const bv = b.version ?? '';
      if (av !== bv) return av < bv ? 1 : -1;
      return b.score - a.score;
    });
}

/**
 * Render the standing-preferences section. Score prefixes are omitted: the
 * condition-only search carries no meaningful score.
 *
 * @param hits - preference candidates
 * @param limits - token budget for the section
 */
export function renderPreferenceBlock(
  hits: unknown,
  limits: { tokenBudget: number },
): RenderedRecall {
  const selected = selectPreferences(hits);
  if (!selected.length) return { block: '', included: [], refs: [] };
  const budgetChars = Math.max(120, Math.round(limits.tokenBudget * CHARS_PER_TOKEN));
  return fitFragments(PREFERENCE_HEADER, selected, budgetChars, false);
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
 */
export function applyRecall(
  ctx: CordisContext,
  client: AgentArtsMemoryClient,
  config: ResolvedMemoryConfig,
  context: RecallContext,
  identities: SessionIdentities,
): void {
  /**
   * Identity + full search options → hits (RFC 0002). Keys preserve case and
   * distinguish a missing query from an empty one; entries never cross user
   * boundaries. A generation counter drops results that left before an
   * invalidation and returned after it.
   */
  let generation = 0;
  const cache = new Map<string, { at: number; generation: number; hits: MemoryHit[] }>();

  const cacheKey = (
    identity: { actorId: string; assistantId?: string },
    options: SearchBodyOptions,
  ) =>
    JSON.stringify([
      identity.actorId,
      identity.assistantId ?? '',
      options.query === undefined ? null : options.query,
      options.topK ?? null,
      options.minScore ?? null,
      options.strategyType ?? null,
      options.rerank ?? null,
    ]);

  const search = async (
    identity: { actorId: string; assistantId?: string },
    options: SearchBodyOptions,
  ): Promise<MemoryHit[]> => {
    const key = cacheKey(identity, options);
    const now = Date.now();
    const cached = cache.get(key);
    if (cached !== undefined && cached.generation === generation) {
      if (now - cached.at < config.recall.cacheMs) return cached.hits;
      cache.delete(key);
    }
    const started = generation;

    // Recall owns its deadline explicitly: the search sits in front of the
    // model, so it gets the short `recall.timeoutMs`, not the operator
    // timeout, and one HTTP attempt — a retry would only extend the wait.
    const body = buildSearchBody({
      ...options,
      actorId: identity.actorId,
      assistantId: identity.assistantId,
    });
    const timeout = AbortSignal.timeout(config.recall.timeoutMs);
    const payload = await client.searchMemories(body, timeout);
    // An invalidation that happened while this request was in flight owns the
    // answer: the result is dropped, not cached and not injected.
    if (started !== generation) return [];
    const hits = normalizeSearchResponse(payload);
    if (cache.size > 200) cache.clear();
    cache.set(key, { at: now, generation, hits });
    return hits;
  };

  /** Preference checked-state, per session and identity (RFC 0005). */
  interface PreferenceCheck {
    at: number;
    refs: MemoryRef[];
  }
  const checkedBySession = new WeakMap<Session, Map<string, PreferenceCheck>>();
  const checkedSessionless = new Map<string, PreferenceCheck>();

  const preferenceDue = async (
    session: Session | undefined,
    identity: { actorId: string; assistantId?: string },
  ): Promise<boolean> => {
    if (config.recall.preferenceTokenBudget <= 0) return false;
    const key = `${identity.actorId}|${identity.assistantId ?? ''}`;
    const states = session ? checkedBySession.get(session) : checkedSessionless;
    const state = states?.get(key);
    if (!state) return true;
    if (Date.now() - state.at >= config.recall.cacheMs) return true;
    // Compaction removed the injected preferences: reload on the next input.
    return state.refs.length > 0 && !(await context.seen(session, state.refs));
  };

  const loadPreferences = async (
    session: Session | undefined,
    identity: { actorId: string; assistantId?: string },
  ): Promise<RenderedRecall | undefined> => {
    const hits = await search(identity, {
      topK: PREFERENCE_TOP_K,
      strategyType: 'user_preference',
      rerank: false,
    });
    const { fresh } = await context.select(session, hits);
    const rendered = renderPreferenceBlock(fresh, {
      tokenBudget: config.recall.preferenceTokenBudget,
    });
    if (rendered.block === '') {
      // An empty result is cached by its search key; the checked-state only
      // needs the TTL gate.
      return undefined;
    }
    const key = `${identity.actorId}|${identity.assistantId ?? ''}`;
    if (session) {
      const states = checkedBySession.get(session) ?? new Map<string, PreferenceCheck>();
      states.set(key, { at: Date.now(), refs: rendered.refs });
      checkedBySession.set(session, states);
    } else {
      checkedSessionless.set(key, { at: Date.now(), refs: rendered.refs });
    }
    return rendered;
  };

  /**
   * The most recent still-visible real user task (RFC 0003): the follow-up
   * query for short inputs like "继续". Bounded look-back; degrade to no
   * query on any read failure.
   */
  const followupQuery = async (session: Session | undefined, minChars: number): Promise<string> => {
    if (!session?.surface) return '';
    try {
      const visible = new Set(session.surface.nodes);
      const total: number = session.seq;
      for (let end = total; end > 0 && total - end < LOOKBACK_LIMIT; end -= LOOKBACK_WINDOW) {
        const start = Math.max(0, end - LOOKBACK_WINDOW);
        const events = await read(session, start, end);
        for (let index = events.length - 1; index >= 0; index--) {
          const event = events[index]!;
          if (event.type !== 'user/message' || !visible.has(event.seq)) continue;
          const source = (event.data as { source?: { kind?: string } }).source;
          if (source !== undefined && source.kind !== 'user') continue;
          const composed = composeQuery(extractQuery([event.data]));
          if (composed.length >= minChars) return composed;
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

  ctx.on('agent/pre-step', async (payload: PreStepPayload, next: () => Promise<Decision>) => {
    // Admission belongs to the whole waterfall. Never retry or swallow a downstream error.
    const decision = await next();
    if (decision.kind !== 'enter' || payload.step !== 1 || !decision.messages.length)
      return decision;

    try {
      const { agent } = payload;
      const session = agent?.session;
      // Search on behalf of the session's own identity; a session without a
      // confirmable identity skips recall instead of falling back.
      const identity = await identities.searchIdentity(
        session !== undefined ? String(session.id ?? '') : undefined,
      );
      if (identity === undefined) return decision;
      // Search the admitted user input only. Other listeners can redact text
      // or append runtime context that must not become a search query.
      const userText = extractQuery(
        decision.messages.filter(
          (message) => message.source === undefined || message.source.kind === 'user',
        ),
      );

      // Preferences load on the first admitted real user input of a session,
      // before the task-query length gate (RFC 0005); one attempt, and a
      // failure never affects the task lane.
      const preferences =
        userText !== '' && (await preferenceDue(session, identity))
          ? loadPreferences(session, identity).catch(() => undefined)
          : undefined;

      // Task query: compose, cap, and fall back to the session's last real
      // task for short follow-ups (RFC 0003).
      let query = composeQuery(userText);
      if (query.length < config.recall.minQueryChars)
        query = await followupQuery(session, config.recall.minQueryChars);

      const recalled = await (query !== ''
        ? search(identity, {
            query,
            topK: config.recall.topK,
            minScore: config.recall.minScore,
            rerank: config.rerank,
          }).catch(() => [] as MemoryHit[])
        : ([] as MemoryHit[]));

      const preference = await preferences;
      if (preference === undefined && recalled.length === 0) return decision;
      const { fresh } = await context.select(session, recalled);
      const task =
        fresh.length > 0
          ? renderRecallBlock(fresh, {
              tokenBudget: config.recall.tokenBudget,
              minScore: config.recall.minScore,
              searchToolAvailable: config.tools.enabled,
            })
          : { block: '', included: [], refs: [] as MemoryRef[] };

      // One message, preferences above task memories; task refs shift past
      // the preference section so position checks still see the same text.
      const text =
        preference && task.block !== ''
          ? `${preference.block}\n\n${task.block}`
          : (preference?.block ?? task.block);
      const refs =
        preference && task.block !== ''
          ? [...preference.refs, ...offsetRefs(task.refs, preference.block.length + 2)]
          : (preference?.refs ?? task.refs);
      if (text === '') return decision;

      return {
        ...decision,
        messages: [createRecallMessage(text, refs), ...decision.messages],
      };
    } catch {
      // Degrade silently: recall is an optimisation, never a dependency.
      return decision;
    }
  });
}
