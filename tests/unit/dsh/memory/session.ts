import {
  deriveEventMessage,
  snapshotSessionEvent,
  type Session,
  type SessionEvent,
} from '@deepseek-ai/dsh-session';
import { vi } from 'vitest';

/** Small append/replace surface with real DSH event snapshots and message projection. */
export function makeSession() {
  const events: SessionEvent[] = [];
  const surface = { nodes: [] as number[], contentGeneration: 0, replaceGeneration: 0 };
  const readEvents = vi.fn(async (from: number, to: number) => events.slice(from, to));
  const session = {
    id: 'session',
    get seq() {
      return events.length;
    },
    surface,
    readEvents,
    deriveEventMessage,
  } as unknown as Session;
  function append(type: string, data: unknown, replace?: number[]) {
    const seq = events.length;
    const event = snapshotSessionEvent({
      seq,
      time: 1000 + seq,
      type,
      data,
      ...(replace
        ? {
            surfaceOp: { op: 'replace', startSeq: replace[0], endSeq: replace.at(-1) },
            sourceEventSeqs: replace,
          }
        : { surfaceOp: 'append' }),
    } as SessionEvent);
    if (replace) {
      surface.nodes.splice(surface.nodes.indexOf(replace[0]), replace.length, seq);
      surface.contentGeneration++;
      surface.replaceGeneration++;
    } else surface.nodes.push(seq);
    events.push(event);
    return event;
  }
  return { session, events, surface, readEvents, append };
}
