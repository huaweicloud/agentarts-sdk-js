/**
 * Shared contract for reporting live recall queries.
 *
 * Client-safe on purpose: the browser half of the plugin imports the path,
 * query-parameter names and the query cap from here, while the host half
 * registers the route — so both sides agree without either importing the
 * other.
 *
 * @module dsh-agentarts-memory/shared/recall-progress
 */

/** Owner-only exact route streaming the live queries of one recall turn. */
export const RECALL_PROGRESS_PATH = '/api/dsh-agentarts-memory/recall-progress';

/** Query parameter carrying the DSH session id the recall turn belongs to. */
export const RECALL_PROGRESS_SESSION_PARAM = 'sessionId';

/** Query parameter carrying the positive turn number within that session. */
export const RECALL_PROGRESS_TURN_PARAM = 'turn';

/**
 * Cap for one reported query string, counted in UTF-16 units — the same
 * units the browser parser validates — and never split inside a surrogate
 * pair on either side.
 */
export const RECALL_PROGRESS_QUERY_MAX_CHARS = 200;

export function boundRecallProgressQuery(query: unknown): string | undefined {
  if (typeof query !== 'string' || query === '') return undefined;
  if (query.length <= RECALL_PROGRESS_QUERY_MAX_CHARS) return query;
  let end = RECALL_PROGRESS_QUERY_MAX_CHARS;
  // Retreat if the last kept unit would leave only the high surrogate.
  const last = query.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return query.slice(0, end);
}
