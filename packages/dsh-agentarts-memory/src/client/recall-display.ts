/**
 * Presentation-only timing for the inline recall line.
 *
 * The search path and tool execution never wait for this state. It only keeps
 * a completed progress line on screen long enough to paint, and long enough
 * for each query in a multi-call turn to appear once in the rotation.
 *
 * @module dsh-agentarts-memory/client/recall-display
 */

/** Cadence used by RecallStatus when cycling the displayed queries. */
export const RECALL_QUERY_CYCLE_MS = 900;

/** Minimum time a recall line stays visible after it first appears. */
export const RECALL_MIN_VISIBLE_MS = 1500;

/** Short grace after an already-visible line becomes inactive. */
export const RECALL_DISMISS_MS = 180;

/** Upper bound on the showcase dwell, even if a turn made many calls. */
export const RECALL_MAX_DWELL_MS = 5000;

/** Keep the rotating list bounded; the newest distinct queries win. */
export const RECALL_MAX_QUERIES = 8;

export interface RecallDisplayState {
  readonly visible: boolean;
  readonly visibleSince: number | null;
  readonly queries: readonly string[];
  readonly active: boolean;
  readonly hideAt: number | null;
}

export interface RecallDisplayActivity {
  /** A new live signal arrived (tool start/result or an auto-recall frame). */
  readonly pulse: boolean;
  /** At least one recall source is still genuinely active. */
  readonly active: boolean;
  /** Queries newly observed by this signal. */
  readonly queries: readonly string[];
}

export const HIDDEN_RECALL_DISPLAY: RecallDisplayState = Object.freeze({
  visible: false,
  visibleSince: null,
  queries: Object.freeze([]),
  active: false,
  hideAt: null,
});

/**
 * Add distinct queries in arrival order, keeping only the newest bounded
 * window. Empty strings do not become visible query text.
 */
export function mergeRecallQueries(
  existing: readonly string[],
  incoming: readonly string[],
): readonly string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const query of [...existing, ...incoming]) {
    if (query === '' || seen.has(query)) continue;
    seen.add(query);
    merged.push(query);
  }
  const bounded = merged.slice(-RECALL_MAX_QUERIES);
  if (
    bounded.length === existing.length &&
    bounded.every((query, index) => query === existing[index])
  ) {
    return existing;
  }
  return Object.freeze(bounded);
}

function dwellMs(queryCount: number): number {
  return Math.min(
    RECALL_MAX_DWELL_MS,
    Math.max(RECALL_MIN_VISIBLE_MS, queryCount * RECALL_QUERY_CYCLE_MS),
  );
}

function hideAtFor(
  visibleSince: number,
  queries: readonly string[],
  now: number,
): number {
  return Math.max(
    visibleSince + dwellMs(queries.length),
    now + RECALL_MIN_VISIBLE_MS,
    now + RECALL_DISMISS_MS,
  );
}

/**
 * Advance one turn's inline display. Pure and deterministic for a supplied
 * clock, so quick searches can be tested without touching retrieval timing.
 */
export function advanceRecallDisplay(
  state: RecallDisplayState,
  activity: RecallDisplayActivity,
  now: number,
): RecallDisplayState {
  if (!activity.pulse && !activity.active) {
    if (!state.visible || !state.active) return state;
    const visibleSince = state.visibleSince ?? now;
    return {
      ...state,
      active: false,
      hideAt: hideAtFor(visibleSince, state.queries, now),
    };
  }

  const queries = mergeRecallQueries(
    state.visible ? state.queries : [],
    activity.queries,
  );
  const visibleSince = state.visible ? state.visibleSince ?? now : now;
  if (activity.active) {
    return {
      visible: true,
      visibleSince,
      queries,
      active: true,
      hideAt: null,
    };
  }
  return {
    visible: true,
    visibleSince,
    queries,
    active: false,
    hideAt: hideAtFor(visibleSince, queries, now),
  };
}

/** Clear a displayed episode; a later pulse starts a fresh rotation window. */
export function hideRecallDisplay(state: RecallDisplayState): RecallDisplayState {
  return state.visible ? HIDDEN_RECALL_DISPLAY : state;
}
