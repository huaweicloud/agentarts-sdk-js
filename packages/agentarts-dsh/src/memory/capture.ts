/**
 * Capture: after a session ends, push its conversational turns to the cloud so
 * the platform's own memory strategies extract long-term memories.
 *
 * This is the only path that produces memories without the agent explicitly
 * asking, which is why it is off by default: it sends conversation text to a
 * remote service and it costs a server-side extraction pass.
 *
 * Tool calls and tool results are dropped on purpose — the extraction strategies
 * work on dialogue, and shell output is exactly the kind of content that should
 * not be uploaded.
 *
 * @module agentarts-dsh/memory/capture
 */

import type { MemoryGateway } from './gateway.js';
import type { ActorResolver } from './actor.js';
import type { MemoryLogger } from './log.js';
import type { Readiness, ResolvedMemoryConfig } from './memory-config.js';
import type { CordisContext } from '../types.js';

/** Cap on one rendered turn, in characters. */
export const TURN_CHAR_LIMIT = 4000;

/** One captured dialogue turn. */
export interface DialogueTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** A DSH session event as observed by the `session/event` listener. */
interface SessionEvent {
  type?: string;
  data?: { content?: unknown; message?: { content?: unknown } };
}

/** The DSH session surface capture relies on. */
interface SessionLike {
  id?: unknown;
  seq?: unknown;
}

/**
 * Flatten message content blocks into plain text.
 *
 * @param blocks - content block array (or a bare string)
 */
export function flattenBlocks(blocks: unknown): string {
  if (typeof blocks === 'string') return blocks.trim();
  if (!Array.isArray(blocks)) return '';
  const parts: string[] = [];
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text;
      if (typeof text === 'string') parts.push(text);
    }
  }
  return parts.join('\n').trim();
}

/**
 * Render the conversational turns of session events, keeping only the newest
 * `maxMessages` of them.
 *
 * @param events - session events, oldest first
 * @param maxMessages - cap on returned turns
 */
export function renderTurns(events: unknown, maxMessages: number): DialogueTurn[] {
  if (!Array.isArray(events)) return [];
  const turns: DialogueTurn[] = [];

  for (const event of events as SessionEvent[]) {
    if (event === null || typeof event !== 'object') continue;
    if (event.type === 'user/message') {
      const content = flattenBlocks(event.data?.content);
      if (content !== '') turns.push({ role: 'user', content: content.slice(0, TURN_CHAR_LIMIT) });
      continue;
    }
    if (event.type === 'assistant/message') {
      const content = flattenBlocks(event.data?.message?.content);
      if (content !== '') turns.push({ role: 'assistant', content: content.slice(0, TURN_CHAR_LIMIT) });
    }
  }

  const cap = Number.isInteger(maxMessages) && maxMessages > 0 ? maxMessages : 40;
  return turns.slice(-cap);
}

/**
 * Register the `session/disposed` capture hook.
 *
 * @param ctx - Cordis plugin context
 * @param gateway - cloud gateway
 * @param config - resolved configuration
 * @param readiness - result of `checkReady` at activation
 * @param log - logger from `createLogger`
 * @param actorFor - exact-session actor resolver
 */
export function applyCapture(
  ctx: CordisContext,
  gateway: MemoryGateway,
  config: ResolvedMemoryConfig,
  readiness: Readiness,
  log: MemoryLogger,
  actorFor: ActorResolver = () => undefined,
): void {
  /** Live dialogue events per exact Session; restored history is never replayed here. */
  const liveEvents = new WeakMap<object, SessionEvent[]>();

  ctx.on('session/event', (session: SessionLike, event: SessionEvent) => {
    if (!readiness.ok || !config.capture.enabled) return;
    if (session === null || typeof session !== 'object') return;
    if (event?.type !== 'user/message' && event?.type !== 'assistant/message') return;

    const events = liveEvents.get(session) ?? [];
    events.push(event);
    // Keep memory bounded in long-lived sessions; renderTurns keeps the newest.
    if (events.length > config.capture.maxMessages) events.shift();
    liveEvents.set(session, events);
  });

  ctx.on('session/disposed', (session: SessionLike) => {
    if (!readiness.ok || !config.capture.enabled) return;
    const events = liveEvents.get(session) ?? [];
    liveEvents.delete(session);
    const actorId = actorFor(session);
    if (actorId === null) {
      log.warn(`capture skipped for session ${String(session?.id)}: memory actor is unavailable`);
      return;
    }

    void (async () => {
      try {
        const turns = renderTurns(events, config.capture.maxMessages);
        if (turns.length === 0) return;

        // A stable idempotency key cannot reuse the session id: the cloud would treat
        // every append after the first as a duplicate retry. Bind it to the session's
        // current seq (monotonic per append) so each capture is a distinct, accepted push.
        const pushed = await gateway.pushMessages(String(session.id), turns, {
          idempotencyKey: `${String(session.id)}:${String(session.seq)}`,
          actorId,
        });
        log.info(`captured ${pushed} message(s) from session ${String(session.id)}`);
      } catch (error) {
        log.warn(
          `capture failed for session ${String(session?.id)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    })();
  });
}
