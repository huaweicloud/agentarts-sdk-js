/**
 * Origin tracking for the plugin's own memory tools (RFC 0004): their calls
 * and results are persisted like every other event, but marked
 * `skip_extract=true`, so the memory service never re-extracts a search
 * result as a newly discovered fact.
 *
 * Identification uses the exact names this plugin instance registered and the
 * plugin-written `agentartsMemory` source metadata — never name prefixes or
 * body keywords. The callId association table is per session, bounded, and
 * released when the result is processed or the writer closes.
 *
 * @module dsh-agentarts-memory/persistence/tool-origin
 */

/** One enqueue-time record as the persistence layer captured it. */
export interface OriginRecord {
  type: string;
  payload: { type: string; data?: Record<string, unknown> };
}

/** What the classifier decided about one record. */
export type OriginVerdict = 'memory' | 'foreign' | 'unknown';

/** Cap on tracked unfinished calls per session. */
const MAX_TRACKED_CALLS = 4096;

const CALL_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * One tracked unfinished call: whether it belongs to a memory tool plus the
 * turn/step it happened on, mirroring the journal's pending-call records.
 */
interface TrackedCall {
  memory: boolean;
  turn?: unknown;
  step?: unknown;
}

/** Whether two turn/step values conflict, undefined-tolerant (journal parity). */
function conflicts(a: unknown, b: unknown): boolean {
  return a !== undefined && b !== undefined && a !== b;
}

/**
 * The per-instance origin index. One instance lives on the journal and is
 * shared by every session the process writes.
 */
export class MemoryToolOrigin {
  /** Exact names of the memory tools this plugin instance registered. */
  readonly names: ReadonlySet<string>;

  /**
   * callId → tracked call, per session, insertion-ordered for eviction. `null`
   * marks an id reused while its previous call never finished: it cannot be
   * resolved locally and defers to the journal's bounded history lookup.
   */
  private readonly sessions = new Map<string, Map<string, TrackedCall | null>>();

  /** Enqueue-time skip decisions that could not be resolved locally. */
  unknownDecisions = 0;

  constructor(
    names: Iterable<string> = [],
    private readonly toolsActive: () => boolean = () => true,
  ) {
    this.names = new Set(names);
  }

  private table(sessionId: string): Map<string, TrackedCall | null> {
    let table = this.sessions.get(sessionId);
    if (!table) {
      table = new Map();
      this.sessions.set(sessionId, table);
    }
    return table;
  }

  /**
   * Classify one record at enqueue time. A `tool/call` registers its callId —
   * even when only results are extractable, the association must exist for
   * the later result (RFC 0004); an id reused while its previous call is
   * unfinished becomes unresolvable instead of overwriting the earlier call.
   * A `tool/result` prefers the plugin-written source marker, then the
   * association table, judging by the same unfinished-call, turn and step
   * rules as the journal's bounded look-back. Anything else is foreign.
   * With no registered names the index is inert: no event belongs to a
   * memory tool, including marker-carrying ones.
   */
  classify(sessionId: string, record: OriginRecord): OriginVerdict {
    if (!this.names.size) return 'foreign';
    const data = record.payload?.data ?? {};
    if (record.type === 'tool/call') {
      const name = data.name;
      const callId = data.callId;
      const named = typeof name === 'string' && name.trim() !== '';
      const isMemory = named && this.toolsActive() && this.names.has(name);
      if (typeof callId === 'string' && CALL_ID.test(callId)) {
        const table = this.table(sessionId);
        const prior = table.get(callId);
        table.delete(callId);
        table.set(
          callId,
          named && prior === undefined ? { memory: isMemory, turn: data.turn, step: data.step } : null,
        );
        if (table.size > MAX_TRACKED_CALLS) {
          const oldest = table.keys().next().value;
          if (oldest !== undefined) table.delete(oldest);
        }
      }
      if (!named) return 'unknown';
      return isMemory ? 'memory' : 'foreign';
    }
    if (record.type === 'tool/result') {
      const marker = (data.meta as { agentartsMemory?: unknown } | undefined)?.agentartsMemory;
      const callId = (data.message as { toolCallId?: unknown } | undefined)?.toolCallId;
      if (marker !== null && typeof marker === 'object') {
        if (typeof callId === 'string') this.sessions.get(sessionId)?.delete(callId);
        return 'memory';
      }
      return this.consume(sessionId, callId, data.turn, data.step);
    }
    return 'foreign';
  }

  /** Match a result once, whether the index is live or rebuilt from the committed tail. */
  consume(sessionId: string, callId: unknown, turn?: unknown, step?: unknown): OriginVerdict {
    if (typeof callId !== 'string' || !CALL_ID.test(callId)) return 'unknown';
    const table = this.sessions.get(sessionId);
    const tracked = table?.get(callId);
    table?.delete(callId);
    if (!tracked || conflicts(turn, tracked.turn) || conflicts(step, tracked.step)) {
      this.unknownDecisions += 1;
      return 'unknown';
    }
    return tracked.memory ? 'memory' : 'foreign';
  }

  /** Drop one session's association table (writer closed or session removed). */
  releaseSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}
