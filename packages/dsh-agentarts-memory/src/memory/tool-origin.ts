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
 * @module dsh-agentarts-memory/memory/tool-origin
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
 * The per-instance origin index. One instance lives on the journal and is
 * shared by every session the process writes.
 */
export class MemoryToolOrigin {
  /** Exact names of the memory tools this plugin instance registered. */
  readonly names: ReadonlySet<string>;

  /** callId → is-memory-tool, per session, insertion-ordered for eviction. */
  private readonly sessions = new Map<string, Map<string, boolean>>();

  /** Enqueue-time skip decisions that could not be resolved locally. */
  unknownDecisions = 0;

  constructor(names: Iterable<string> = []) {
    this.names = new Set(names);
  }

  private table(sessionId: string): Map<string, boolean> {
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
   * the later result (RFC 0004). A `tool/result` prefers the plugin-written
   * source marker, then the association table. Anything else is foreign.
   * With no registered names the index is inert: no event belongs to a
   * memory tool, including marker-carrying ones.
   */
  classify(sessionId: string, record: OriginRecord): OriginVerdict {
    if (!this.names.size) return 'foreign';
    const data = record.payload?.data ?? {};
    if (record.type === 'tool/call') {
      const name = data.name;
      const callId = data.callId;
      const isMemory = typeof name === 'string' && this.names.has(name);
      if (typeof callId === 'string' && CALL_ID.test(callId)) {
        const table = this.table(sessionId);
        table.delete(callId);
        table.set(callId, isMemory);
        if (table.size > MAX_TRACKED_CALLS) {
          const oldest = table.keys().next().value;
          if (oldest !== undefined) table.delete(oldest);
        }
      }
      return isMemory ? 'memory' : 'foreign';
    }
    if (record.type === 'tool/result') {
      const marker = (data.meta as { agentartsMemory?: unknown } | undefined)?.agentartsMemory;
      if (marker !== null && typeof marker === 'object') return 'memory';
      const callId = (data.message as { toolCallId?: unknown } | undefined)?.toolCallId;
      if (typeof callId !== 'string' || !CALL_ID.test(callId)) return 'unknown';
      const table = this.sessions.get(sessionId);
      const known = table?.get(callId);
      if (known === undefined) {
        this.unknownDecisions += 1;
        return 'unknown';
      }
      // The result is processed: release the association.
      table!.delete(callId);
      return known ? 'memory' : 'foreign';
    }
    return 'foreign';
  }

  /** Fold a bounded committed-range verdict back into the table. */
  learn(sessionId: string, callId: string, isMemory: boolean): void {
    if (!CALL_ID.test(callId)) return;
    const table = this.table(sessionId);
    table.delete(callId);
    table.set(callId, isMemory);
    if (table.size > MAX_TRACKED_CALLS) {
      const oldest = table.keys().next().value;
      if (oldest !== undefined) table.delete(oldest);
    }
  }

  /** Drop one session's association table (writer closed or session removed). */
  releaseSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}
