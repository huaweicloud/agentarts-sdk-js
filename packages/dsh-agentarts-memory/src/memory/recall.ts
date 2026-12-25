/**
 * Automatic recall: inject a small, relevance-ranked slice of cloud memory in
 * front of the user messages that are about to enter a step.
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
 * - Every failure degrades to `next()`: memory recall must never be able to
 *   break a conversation.
 *
 * @module dsh-agentarts-memory/memory/recall
 */

import { randomUUID } from 'node:crypto';

import { effectiveActorId, type ActorResolver } from './actor.js';
import type { Readiness, ResolvedMemoryConfig } from './memory-config.js';
import type { MemoryHit } from './search-shape.js';
import { buildSearchBody, normalizeSearchResponse } from './search-shape.js';
import type { AgentArtsMemoryClient } from '../shared/agentarts-memory-client.js';
import type { CordisContext } from '../types.js';

/** Rough characters-per-token ratio used for the injection budget (conservative). */
export const CHARS_PER_TOKEN = 3;

/** Marker that makes injected context recognisable in the transcript. */
export const RECALL_MARKER = '[AgentArts memory]';

/** One message entering a step, as carried by the pre-step payload. */
interface PendingMessage {
  content?: unknown;
}

/** The agent of a pre-step payload, carrying its DSH session. */
interface PreStepAgent {
  session?: unknown;
}

/** The pre-step waterfall payload. */
interface PreStepPayload {
  agent?: PreStepAgent;
  messages?: readonly PendingMessage[];
}

/** The frozen user message carrying the recall block. */
export interface RecallMessage {
  id: string;
  role: 'user';
  content: Array<{ type: 'text'; text: string }>;
  source: { kind: 'user' };
}

/** Result of {@link renderRecallBlock}: the text plus the hits it contains. */
export interface RenderedRecall {
  block: string;
  included: MemoryHit[];
}

/**
 * Concatenate the text of the messages entering this step into one query.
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
  return parts.join('\n').replace(/\s+/g, ' ').trim();
}

/**
 * Render the recall block, dropping low-score hits and respecting a token
 * budget. Returns the rendered text plus the exact hits written into it, so the
 * caller can mark only those as injected — a hit truncated by the budget stays
 * eligible for a later step.
 *
 * @param hits - search hits to render
 * @param limits - budget and score floor
 */
export function renderRecallBlock(
  hits: unknown,
  limits: { tokenBudget: number; minScore: number },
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

  if (usable.length === 0) return { block: '', included: [] };

  const budgetChars = Math.max(120, Math.round(limits.tokenBudget * CHARS_PER_TOKEN));
  const header = `${RECALL_MARKER} Possibly relevant long-term memories recalled from Huawei Cloud (score in brackets). Use huawei_memory_search for more, and ignore anything unrelated to the current task.`;
  const lines: string[] = [];
  const included: MemoryHit[] = [];
  let used = header.length;

  for (const hit of usable) {
    const type =
      hit.strategyType === undefined || hit.strategyType === '' ? 'memory' : hit.strategyType;
    const line = `- [${(hit.score ?? 0).toFixed(2)}] (${type}) ${hit.content}`;
    if (used + line.length + 1 > budgetChars) break;
    lines.push(line);
    included.push(hit);
    used += line.length + 1;
  }

  if (lines.length === 0) return { block: '', included: [] };
  return { block: [header, ...lines].join('\n'), included };
}

/**
 * Build one frozen, identified user message carrying plugin-injected context.
 *
 * `source.kind` is `user` because that is the only 4-value union this DSH build
 * declares for `MessageSource` (`user` / model / `tool` / `system-prompt`) and
 * the pre-step contract accepts `UserMessage`s only. Provenance is stated in
 * the text instead.
 *
 * @param text - rendered context block
 * @returns frozen UserMessage
 */
export function createRecallMessage(text: string): RecallMessage {
  const message = {
    id: randomUUID(),
    role: 'user' as const,
    content: [{ type: 'text' as const, text }],
    source: { kind: 'user' as const },
  };
  Object.freeze(message.content[0]);
  Object.freeze(message.content);
  Object.freeze(message.source);
  return Object.freeze(message) as RecallMessage;
}

/**
 * Register the `agent/pre-step` waterfall.
 *
 * @param ctx - Cordis plugin context
 * @param client - the shared AgentArts data-plane client
 * @param config - resolved configuration
 * @param readiness - result of `checkReady` at activation
 * @param actorFor - exact-session actor resolver
 */
export function applyRecall(
  ctx: CordisContext,
  client: AgentArtsMemoryClient,
  config: ResolvedMemoryConfig,
  readiness: Readiness,
  actorFor: ActorResolver = () => undefined,
): void {
  /** Per-agent set of already-injected memory texts, so a multi-step turn does not repeat itself. */
  const injected = new WeakMap<object, Set<string>>();
  /** Actor + query → hits cache. Results must never cross user boundaries. */
  const cache = new Map<string, { at: number; hits: MemoryHit[] }>();

  const cacheKey = (actorId: string, query: string) =>
    JSON.stringify([actorId, query.toLowerCase()]);

  const search = async (actorId: string, query: string): Promise<MemoryHit[]> => {
    const key = cacheKey(actorId, query);
    const now = Date.now();
    const cached = cache.get(key);
    if (cached !== undefined && now - cached.at < config.recall.cacheMs) return cached.hits;

    // Recall owns its deadline explicitly: the search sits in front of the
    // model, so it gets the short `recall.timeoutMs`, not the operator
    // timeout, and one HTTP attempt — a retry would only extend the wait.
    const body = buildSearchBody({
      query,
      topK: config.recall.topK,
      minScore: config.recall.minScore,
      actorId,
      assistantId: config.assistantId,
      rerank: config.rerank,
    });
    const timeout = AbortSignal.timeout(config.recall.timeoutMs);
    const payload = await client.searchMemories(body, timeout);
    const hits = normalizeSearchResponse(payload);
    if (cache.size > 200) cache.clear();
    cache.set(key, { at: now, hits });
    return hits;
  };

  ctx.on('agent/pre-step', async (payload: PreStepPayload, next: () => unknown) => {
    if (!readiness.ok || !config.recall.enabled) return next();

    try {
      const agent = payload?.agent;
      const actorId = effectiveActorId(actorFor(agent?.session), config);
      if (actorId === null) return next();
      const query = extractQuery(payload?.messages);
      if (query.length < config.recall.minQueryChars) return next();

      const hits = await search(actorId, query);
      let seen = agent === undefined ? undefined : injected.get(agent);
      if (agent !== undefined && seen === undefined) {
        seen = new Set<string>();
        injected.set(agent, seen);
      }

      const fresh = (hits ?? []).filter((hit) => seen === undefined || !seen.has(hit.content));
      const { block, included } = renderRecallBlock(fresh, {
        tokenBudget: config.recall.tokenBudget,
        minScore: config.recall.minScore,
      });
      if (block === '') return next();

      // Only hits that really entered the block are considered injected; a hit
      // dropped by the token budget stays eligible for a later step.
      for (const hit of included) seen?.add(hit.content);

      return {
        kind: 'enter',
        messages: [createRecallMessage(block), ...(payload.messages ?? [])],
      };
    } catch {
      // Degrade silently: recall is an optimisation, never a dependency.
      return next();
    }
  });
}
