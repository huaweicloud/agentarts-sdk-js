import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session';
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';
import { SessionIdentityError } from '../shared/identity.js';
import { MEMORY_TOOL_NAMES, SESSION_HISTORY_TOOL_NAME } from '../shared/tool-names.js';
import { truncateByCodePoints } from './query.js';
import type { DshSessionPersistence } from '../persistence/session-persistence.js';
import { SessionStoreError } from '../shared/session-store-error.js';
import {
  SessionHistoryUnavailableError,
  SessionSeedPendingError,
  type HistoryReadAccess,
} from '../persistence/journal.js';

const MEMORY_TOOLS = new Set<string>([...MEMORY_TOOL_NAMES, SESSION_HISTORY_TOOL_NAME]);

/** Default window: the tail N events of a session. */
export const DEFAULT_WINDOW = 8;
/** Hard cap of events per window. */
export const MAX_WINDOW = 24;
/** Per-event text cap, in UTF-16 code units. */
const EVENT_TEXT_CHARS = 1200;

/** One event of the model-facing window. */
interface HistoryEventView {
  seq: number;
  type: string;
  time: number;
  text: string;
}

/** One session window in the tool output. */
export interface SessionWindow {
  session_id: string;
  offset: number;
  total_events: number;
  truncated: boolean;
  events: HistoryEventView[];
  previous_offset?: number;
  next_offset?: number;
}

/** Text blocks (or legacy plain strings) of a message content value. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (
      (block as { type?: unknown } | null)?.type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    )
      parts.push((block as { text: string }).text);
  }
  return parts.join('\n');
}

/** Conversational text of one stored event; control or textless events yield none. */
function eventText(event: SessionEvent, memoryCalls: Set<string>): string | undefined {
  const data = (event as { data?: unknown }).data;
  if (data === null || typeof data !== 'object') return undefined;
  const holder = data as Record<string, unknown>;
  const message = (holder.message ?? holder) as Record<string, unknown>;
  const content = message.content ?? holder.content;
  const prefixed = (role: string): string | undefined => {
    const text = textOf(content);
    return text.trim() === '' ? undefined : `${role}: ${text}`;
  };
  switch (event.type) {
    case 'user/message': {
      const source = message.source ?? holder.source;
      if (source != null && (typeof source !== 'object' || (source as { kind?: unknown }).kind !== 'user'))
        return undefined;
      return prefixed('user');
    }
    case 'assistant/message':
      return prefixed('assistant');
    case 'tool/call': {
      const name = typeof holder.name === 'string' ? holder.name.trim() : '';
      if (typeof holder.callId === 'string') {
        if (MEMORY_TOOLS.has(name)) memoryCalls.add(holder.callId);
        else memoryCalls.delete(holder.callId);
      }
      if (MEMORY_TOOLS.has(name)) return undefined;
      const args = typeof holder.arguments === 'string' ? holder.arguments : '';
      const parts = [name, args.trim() === '' ? '' : args].filter(Boolean);
      return parts.length ? parts.join(' ') : undefined;
    }
    case 'tool/result':
      // Retrieval results repeat earlier context and are not original evidence.
      if (typeof message.toolCallId === 'string' && memoryCalls.delete(message.toolCallId))
        return undefined;
      if ((holder.meta as { agentartsMemory?: unknown } | undefined)?.agentartsMemory)
        return undefined;
      return prefixed('tool');
    default:
      return undefined;
  }
}

/** A candidate that exists but cannot be read: dropped, never its id leaked. */
const UNREADABLE = { unreadable: true } as const;

/** Either an unreadable candidate or the read window plus the budget left. */
type WindowOutcome =
  | { unreadable: true }
  | { window: SessionWindow; budget: number; createdAt: number };

/**
 * Read one window of one session through the mounted persistence service.
 *
 * The read is guarded end-to-end by the history access (stored owner, cwd,
 * Space, format, live binding) and pinned to the connection captured when the
 * call started. The window never reaches into a fork's inherited prefix: the
 * floor is the child's own first event, and an offset inside the prefix is
 * transparently clamped up to it. The handle is closed even if cancellation
 * wins the caller's race before the handle opens.
 */
export async function readWindow(
  service: Pick<DshSessionPersistence, 'open'>,
  id: SessionId,
  history: HistoryReadAccess,
  signal: AbortSignal,
  request: { offset?: number; limit?: number; budget: number },
): Promise<WindowOutcome> {
  try {
    const handle = await service.open(id, 'read', { signal, history });
    try {
      signal.throwIfAborted();
      // A fork's inherited prefix may originate from another working
      // directory: the model-facing window starts at the child's own events.
      const floor = Math.max(0, handle.inheritedEventCount);
      // Opening already verified the session and probed its message count.
      const total = handle.lastCount;
      const windowSize = Math.min(request.limit ?? DEFAULT_WINDOW, MAX_WINDOW);
      const start =
        request.offset === undefined
          ? Math.max(floor, total - windowSize)
          : Math.max(floor, request.offset);
      const count = Math.max(0, Math.min(windowSize, total - start));
      const events =
        count > 0 ? (await handle.read(start, count, { signal })).events : [];
      const projected: HistoryEventView[] = [];
      const memoryCalls = new Set<string>();
      let budget = request.budget;
      let truncated = false;
      // Count every examined raw event, including skipped control events, so
      // paging advances by absolute raw positions rather than projected count.
      let scanned = 0;
      for (const event of events) {
        const original = eventText(event, memoryCalls);
        if (original === undefined) {
          scanned += 1;
          continue;
        }
        if (budget <= 0) {
          truncated = true;
          break;
        }
        const text = truncateByCodePoints(original, Math.min(EVENT_TEXT_CHARS, budget));
        truncated ||= text.length < original.length;
        budget -= text.length;
        projected.push({ seq: event.seq, type: event.type, time: event.time, text });
        scanned += 1;
      }
      const window: SessionWindow = {
        session_id: id,
        offset: start,
        total_events: total,
        truncated,
        events: projected,
      };
      if (start > floor) window.previous_offset = Math.max(floor, Math.min(total, start) - windowSize);
      const next = start + scanned;
      if (next < total) window.next_offset = next;
      return { window, budget, createdAt: handle.header.createdAt };
    } finally {
      // The handle is released on success, failure and cancellation alike.
      await handle.close();
    }
  } catch (error) {
    if (signal.aborted) throw error;
    // A guard refusal or a denied/absent read target is one sanitized
    // outcome: the candidate existed but could not be read. Everything else
    // (401, timeouts, 5xx, protocol) stays an upstream failure.
    if (sourceUnavailable(error)) return UNREADABLE;
    throw error;
  }
}

export function sourceUnavailable(error: unknown): boolean {
  return error instanceof SessionHistoryUnavailableError ||
    error instanceof SessionIdentityError ||
    error instanceof SessionSeedPendingError ||
    error instanceof SessionPersistenceNotFoundError ||
    (error instanceof SessionStoreError && (error.status === 403 || error.status === 404));
}
