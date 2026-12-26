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
 * - Every recall failure preserves the downstream decision: memory recall must never be able to
 *   break a conversation.
 *
 * @module dsh-agentarts-memory/memory/recall
 */

import { randomUUID } from 'node:crypto';
import type { Session } from '@deepseek-ai/dsh-session';
import { memoryRef, renderMemory, type MemoryRef, type RecallContext } from './context.js';

import type { ResolvedMemoryConfig } from './memory-config.js';
import type { MemoryHit } from './search-shape.js';
import { buildSearchBody, normalizeSearchResponse } from './search-shape.js';
import type { SessionIdentities } from '../shared/identity.js';
import type { AgentArtsMemoryClient } from '../shared/agentarts-memory-client.js';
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
 * eligible for a later turn.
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

  if (usable.length === 0) return { block: '', included: [] };

  const budgetChars = Math.max(120, Math.round(limits.tokenBudget * CHARS_PER_TOKEN));
  // Only point at the search tool when it is actually registered: telling the
  // model to call `huawei_memory_search` with tools disabled hands it an
  // instruction the current configuration cannot execute.
  const header = `${RECALL_MARKER} Possibly relevant long-term memories recalled from Huawei Cloud (score in brackets).${
    limits.searchToolAvailable === false ? '' : ' Use huawei_memory_search for more,'
  } and ignore anything unrelated to the current task.`;
  const lines: string[] = [];
  const included: MemoryHit[] = [];
  let used = header.length;

  for (const hit of usable) {
    const line = renderMemory(hit);
    // A hit that does not fit does not end the sweep: shorter, lower-ranked
    // hits may still fit, and only what is actually written counts as injected.
    if (used + line.length + 1 > budgetChars) continue;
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
 * DSH user-role messages carry a producer-specific source. The codec only
 * admits real user input for extraction, including after replay.
 *
 * @param text - rendered context block
 * @param included - only those hits that fit the budget
 * @returns frozen UserMessage
 */
export function createRecallMessage(text: string, included: MemoryHit[] = []): RecallMessage {
  const message: RecallMessage = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'agentarts-memory',
      form: 'recall',
      ...(included.length
        ? { memories: Object.freeze(included.map((hit) => Object.freeze(memoryRef(hit)))) }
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
  /** Identity + query → hits cache. Results must never cross user boundaries. */
  const cache = new Map<string, { at: number; hits: MemoryHit[] }>();

  const cacheKey = (identity: { actorId: string; assistantId?: string }, query: string) =>
    JSON.stringify([identity.actorId, identity.assistantId ?? '', query.toLowerCase()]);

  const search = async (
    identity: { actorId: string; assistantId?: string },
    query: string,
  ): Promise<MemoryHit[]> => {
    const key = cacheKey(identity, query);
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
      actorId: identity.actorId,
      assistantId: identity.assistantId,
      rerank: config.rerank,
    });
    const timeout = AbortSignal.timeout(config.recall.timeoutMs);
    const payload = await client.searchMemories(body, timeout);
    const hits = normalizeSearchResponse(payload);
    if (cache.size > 200) cache.clear();
    cache.set(key, { at: now, hits });
    return hits;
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
      // Search on behalf of the session's own identity; a session without a
      // confirmable identity skips recall instead of falling back.
      const identity = await identities.searchIdentity(
        agent?.session !== undefined ? String(agent.session.id ?? '') : undefined,
      );
      if (identity === undefined) return decision;
      // Search the admitted user input only. Other listeners can redact text
      // or append runtime context that must not become a search query.
      const query = extractQuery(
        decision.messages.filter(
          (message) => message.source === undefined || message.source.kind === 'user',
        ),
      );
      if (!query || query.length < config.recall.minQueryChars) return decision;

      const hits = await search(identity, query);
      const { fresh } = await context.select(agent?.session, hits);
      const { block, included } = renderRecallBlock(fresh, {
        tokenBudget: config.recall.tokenBudget,
        minScore: config.recall.minScore,
        searchToolAvailable: config.tools.enabled,
      });
      if (block === '') return decision;

      return {
        ...decision,
        messages: [createRecallMessage(block, included), ...decision.messages],
      };
    } catch {
      // Degrade silently: recall is an optimisation, never a dependency.
      return decision;
    }
  });
}
