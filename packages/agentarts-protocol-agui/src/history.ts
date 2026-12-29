import { EventType, type Event } from '@ag-ui/core';
import { EventSchema } from '@ag-ui/core/schemas';
import type { ExecutionPrincipal } from '@huaweicloud/agentarts-sdk/sdk/runtime';
import { ProtocolHttpError, protocolSnapshot } from '@huaweicloud/agentarts-sdk/sdk/runtime';

/** Default and maximum page sizes for the AgentArts AG-UI history extension. */
export const aguiHistoryDefaultPageSize = 50;
export const aguiHistoryMaxPageSize = 1000;
/** Same page-count ceiling as Managed Chat. */
export const aguiHistoryMaxPages = 10000;
const maxHistoryEventBytes = 16 * 1024 * 1024;

/** One read-only history query. `pageIdx` is 1-based and the page is chronological. */
export interface AguiHistoryRequest {
  readonly threadId: string;
  readonly pageIdx: number;
  readonly pageSize: number;
}

/** Verified request identity, never derived from the query string. */
export interface AguiHistoryContext {
  readonly principal: ExecutionPrincipal;
  readonly signal: AbortSignal;
  /** Opaque platform-session scope, when the protocol resolves one. */
  readonly session?: string;
}

/**
 * One history page. Each entry in `messages` is a validated AG-UI event from a
 * completed or interrupted run, in the same shape as the run's SSE stream, and
 * is ordered from oldest to newest. The AgentArts history envelope keeps its
 * historical `messages` field name even though entries are events.
 */
export interface AguiHistoryPage {
  readonly messages: Event[];
  /** Total pages, between 1 and 10000. An empty thread has one empty page. */
  readonly totalPages: number;
}

/**
 * A provider may return one page, or the complete ordered event log for the
 * thread and let the protocol paginate it. Returning the complete event log
 * can be simpler for small threads; page-oriented providers can avoid loading a
 * long history on every request.
 */
export type AguiHistoryResult = AguiHistoryPage | readonly Event[];

export type AguiHistoryProvider = (
  request: AguiHistoryRequest,
  context: AguiHistoryContext,
) => AguiHistoryResult | Promise<AguiHistoryResult>;

function invalidPage(message: string, code = 'INVALID_PAGE'): never {
  throw new ProtocolHttpError(400, code, message);
}

function pageNumber(value: string | null, name: string, maximum: number, fallback: number): number {
  if (value === null) return fallback;
  if (!/^[0-9]+$/u.test(value))
    invalidPage(`Invalid ${name}`, name === 'pageSize' ? 'INVALID_PAGE_SIZE' : 'INVALID_PAGE');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum)
    invalidPage(`Invalid ${name}`, name === 'pageSize' ? 'INVALID_PAGE_SIZE' : 'INVALID_PAGE');
  return parsed;
}

export function parseHistoryPageIndex(value: string | null): number {
  return pageNumber(value, 'pageIdx', aguiHistoryMaxPages, 1);
}

export function parseHistoryPageSize(value: string | null): number {
  return pageNumber(value, 'pageSize', aguiHistoryMaxPageSize, aguiHistoryDefaultPageSize);
}

export function historyTotalPages(count: number, pageSize: number): number {
  return Math.min(aguiHistoryMaxPages, Math.max(1, Math.ceil(count / pageSize)));
}

export function paginateHistory(
  events: readonly Event[],
  request: AguiHistoryRequest,
): AguiHistoryPage {
  const offset = (request.pageIdx - 1) * request.pageSize;
  return {
    messages: events.slice(offset, offset + request.pageSize),
    totalPages: historyTotalPages(events.length, request.pageSize),
  };
}

/**
 * Append the events of one run to a thread's event history. `RUN_STARTED.runId`
 * identifies a run: a later save for the same run replaces the earlier segment
 * instead of duplicating it when an error path retries a history write.
 */
export function mergeHistoryEvents(previous: readonly Event[], next: readonly Event[]): Event[] {
  if (!next.length) return [...previous];
  const runIds = new Set<string>();
  for (const event of next) if (event.type === EventType.RUN_STARTED) runIds.add(event.runId);
  if (!runIds.size) return [...previous, ...next];
  const merged: Event[] = [];
  let skipping = false;
  for (const event of previous) {
    if (event.type === EventType.RUN_STARTED) skipping = runIds.has(event.runId);
    if (!skipping) merged.push(event);
  }
  merged.push(...next);
  return merged;
}

/** Group a flat event history into runs, each starting at RUN_STARTED. */
function historyRuns(events: readonly Event[]): Event[][] {
  const runs: Event[][] = [];
  for (const event of events) {
    if (event.type === EventType.RUN_STARTED || runs.length === 0) runs.push([event]);
    else runs[runs.length - 1]!.push(event);
  }
  return runs;
}

/**
 * Keep an event transcript within its retention budget by dropping the oldest
 * complete runs. One transcript lives in one storage record, so an unbounded
 * conversation would exceed the record size limit and stop being readable.
 * Keeping whole runs preserves RUN_STARTED/RUN_FINISHED pairing, which a client
 * needs to replay the history as AG-UI events. The newest run is always kept.
 */
export function trimHistoryEvents(
  events: readonly Event[],
  limits: { maxMessages: number; maxBytes: number },
): Event[] {
  const runs = historyRuns(events);
  let start = 0;
  while (runs.length - start > 1) {
    const selected = runs.slice(start).flat();
    const withinCount = limits.maxMessages <= 0 || selected.length <= limits.maxMessages;
    const withinBytes =
      limits.maxBytes <= 0 || Buffer.byteLength(JSON.stringify(selected)) <= limits.maxBytes;
    if (withinCount && withinBytes) break;
    start++;
  }
  // A leading fragment left by an older record cannot be replayed as a run.
  while (runs.length - start > 1 && runs[start]![0]?.type !== EventType.RUN_STARTED) start++;
  return runs.slice(start).flat();
}

/** Number of run segments in a flat history; a leading fragment counts as one. */
export function historyRunCount(events: readonly Event[]): number {
  return historyRuns(events).length;
}

/**
 * Keep only the newest `keep` complete runs, dropping any leading fragment.
 * Storage enforces its own node/size budget on the whole record, which the
 * retention limits cannot anticipate; the writer retries with fewer runs and
 * always retains the newest one.
 */
export function limitHistoryRuns(events: readonly Event[], keep: number): Event[] {
  const runs = historyRuns(events);
  let start = Math.max(0, runs.length - Math.max(1, keep));
  while (runs.length - start > 1 && runs[start]![0]?.type !== EventType.RUN_STARTED) start++;
  return runs.slice(start).flat();
}

function invalidHistory(): never {
  throw new ProtocolHttpError(500, 'INVALID_HISTORY', 'Invalid history result');
}

function checkedEvent(value: unknown): Event {
  const parsed = EventSchema.safeParse(value);
  if (!parsed.success) invalidHistory();
  return protocolSnapshot(parsed.data as Event, maxHistoryEventBytes);
}

/** Validate and detach provider-supplied history events before serialising them. */
export function validateHistoryEvents(value: unknown): Event[] {
  if (!Array.isArray(value)) invalidHistory();
  return value.map(checkedEvent);
}

/** Resolve both provider result forms into one validated page. */
export function resolveHistoryPage(result: unknown, request: AguiHistoryRequest): AguiHistoryPage {
  if (Array.isArray(result)) return paginateHistory(validateHistoryEvents(result), request);
  if (result === null || typeof result !== 'object') invalidHistory();
  const value = result as { messages?: unknown; totalPages?: unknown };
  const messages = validateHistoryEvents(value.messages);
  const totalPages = value.totalPages;
  if (
    !Number.isSafeInteger(totalPages) ||
    (totalPages as number) < 1 ||
    (totalPages as number) > aguiHistoryMaxPages
  )
    invalidHistory();
  if (messages.length > request.pageSize) invalidHistory();
  return { messages, totalPages: totalPages as number };
}
