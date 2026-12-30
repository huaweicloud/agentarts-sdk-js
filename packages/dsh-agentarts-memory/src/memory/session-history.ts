/**
 * The explicit cloud session-history tool (`huawei_session_history`): find
 * past DSH sessions in the AgentArts memory space through their stored
 * summaries, or read a known session id directly, and return one bounded
 * window of that session's stored events.
 *
 * Authorization is layered and never widened:
 * - The caller is resolved from the trusted `exec.agent.session` header
 *   (`session.header`, legacy `session.meta`), and the caller's own cloud
 *   Session is probed with the same history guard the reads use (stored
 *   owner, cwd, Space, format, live binding) before anything is searched or
 *   read. In static mode this is what stops a caller whose actor was switched
 *   after the session was stored from reading that history under a new
 *   identity.
 * - The search body carries only the fixed summary filter; actor/assistant
 *   fields are never used as authorization, and no fallback widens a rejected
 *   request — a 401 is an upstream failure, a 403/404 read target is uniformly
 *   "unreadable", and rejected session ids never enter the model output.
 * - Summary records are leads only: their text never reaches the model. A
 *   candidate is usable only when it proves single-session ownership
 *   (`scope.session_id` equal to `record.session_id`, or the legacy
 *   `isolation_level === 'session'`), does not contradict the caller's
 *   identity fields, and stays inside the pinned Space. Records without an
 *   ownership marker are conservatively rejected.
 * - Reads go through the mounted `sessionPersistence` service with a
 *   `HistoryReadAccess` guard; the readable window starts at the child's own
 *   events (`inheritedEventCount`), because a fork's inherited prefix may come
 *   from another working directory. Every returned source is re-`stat`ed
 *   after its read (credential revocation, header change), and the whole call
 *   re-confirms the caller header, the identity binding, the persistence
 *   service and the pinned connection before any result returns.
 *
 * Bounds: one search with `strategy_type=summary` and `top_k<=12`; at most 3
 * validated sessions read; a default tail window of 8 events, at most 24 per
 * window, and a whole-call text budget. Pagination continues with
 * `session_id` + `offset`.
 *
 * @module dsh-agentarts-memory/memory/session-history
 */

import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session';
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';
import { posix, win32 } from 'node:path';

import { buildSearchBody } from './search-shape.js';
import { truncateByCodePoints } from './query.js';
import { classifyFailure, MemoryError } from './failure.js';
import { within } from './abort.js';
import type { ResolvedMemoryConfig } from './memory-config.js';
import { SessionIdentityError, type MemoryIdentity, type SessionIdentities } from '../shared/identity.js';
import type { AgentArtsMemoryClient } from '../shared/agentarts-memory-client.js';
import { SessionStoreError } from '../shared/session-store-error.js';
import {
  SessionHistoryUnavailableError,
  SessionSeedPendingError,
  type HistoryReadAccess,
  type SessionJournal,
} from '../persistence/journal.js';
import type { DshSessionPersistence } from '../persistence/session-persistence.js';
import type { ToolContext, ToolDefinition } from '../types.js';

/** Exact name of the session-history tool (RFC 0004 origin tracking). */
export const SESSION_HISTORY_TOOL_NAME = 'huawei_session_history';

/** The only strategy accepted as a session-source lead. */
const SUMMARY_STRATEGY = 'summary';
/** Summary hits requested per query (bounded fan-out). */
const SEARCH_TOP_K = 12;
/** Sessions actually read per call, after source validation. */
const MAX_SESSIONS = 3;
/** Default window: the tail N events of a session. */
const DEFAULT_WINDOW = 8;
/** Hard cap of events per window. */
const MAX_WINDOW = 24;
/** AgentArts resource-ID grammar, excluding the dot-only path segments. */
const SESSION_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** Per-event text cap, in UTF-16 code units. */
const EVENT_TEXT_CHARS = 1200;
/** Whole-call text budget, in UTF-16 code units. */
const TOTAL_TEXT_CHARS = 24000;

/**
 * Validate a candidate session id: the AgentArts resource grammar, with the
 * dot-only segments Fetch would normalize away refused up front.
 */
function validSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (!SESSION_ID.test(value) || value === '.' || value === '..') return undefined;
  return value;
}

/** Execution context of a tool call, carrying the current agent session. */
interface ToolExec {
  agent?: { session?: unknown };
  /** DSH `ToolRunContext` signal: the host cancelled the tool run. */
  signal?: AbortSignal;
}

/**
 * The trusted caller: its DSH session id and the working directory recorded
 * in the session header (`session.header`, legacy `session.meta`).
 */
function callerOf(exec: unknown): { sessionId?: string; cwd?: string; createdAt?: number } {
  const session = (exec as ToolExec | undefined)?.agent?.session;
  if (session === null || typeof session !== 'object') return {};
  const id = (session as { id?: unknown }).id;
  const sessionId = validSessionId(id);
  const header =
    (session as { header?: unknown; meta?: unknown }).header ??
    (session as { meta?: unknown }).meta;
  const fields = header as { cwd?: unknown; createdAt?: unknown } | null | undefined;
  const path = fields?.cwd;
  const cwd = typeof path === 'string' && (posix.isAbsolute(path) || win32.isAbsolute(path))
    ? path
    : undefined;
  const createdAt = typeof fields?.createdAt === 'number' ? fields.createdAt : undefined;
  return { sessionId, cwd, createdAt };
}

/**
 * The mounted persistence surface this tool reads through. Resolved through
 * Cordis `ctx.get('sessionPersistence')`; the proxy reference differs between
 * lookups, so identity is established by comparing the journal (and the
 * disposal flag), never the proxy itself.
 */
function persistenceOf(ctx: ToolContext, journal: SessionJournal): DshSessionPersistence | undefined {
  const service = ctx.get?.('sessionPersistence') as DshSessionPersistence | undefined;
  if (service?.journal === journal && !service.disposing) return service;
}

/** One event of the model-facing window. */
interface HistoryEventView {
  seq: number;
  type: string;
  time: number;
  text: string;
}

/** One session window in the tool output. */
interface SessionWindow {
  session_id: string;
  offset: number;
  total_events: number;
  truncated: boolean;
  events: HistoryEventView[];
  previous_offset?: number;
  next_offset?: number;
}

/** The canonical tool output. */
interface HistoryOutput {
  no_matching_summary: boolean;
  unreadable: number;
  sessions: SessionWindow[];
}

/**
 * Optional top-level fields may be absent. Scope dimensions, when present,
 * are always non-empty strings.
 */
function contradicts(value: unknown, expected: string | undefined): boolean {
  return value !== undefined && value !== null && value !== '' && value !== expected;
}

function protocolError(): MemoryError {
  return new MemoryError(
    'request',
    'session history search failed because the memory service returned an unexpected response format',
  );
}

/**
 * Validate one summary record as a single-session source lead. Rejects
 * cross-Space records, identity contradictions, unprovable ownership and
 * alias ids (`record.id` and other top-level fields are never a source).
 */
function sessionSourceOf(
  record: Record<string, unknown>,
  space: string,
  identity: MemoryIdentity,
): string | undefined {
  const sessionId = validSessionId(record.session_id);
  if (sessionId === undefined) return undefined;
  if (record.space_id !== space) return undefined;
  if (contradicts(record.actor_id, identity.actorId)) return undefined;
  if (contradicts(record.assistant_id, identity.assistantId)) return undefined;
  const scope = record.scope;
  const legacy = record.isolation_level;
  if (legacy !== undefined && legacy !== 'session') return undefined;
  if (scope === undefined) {
    // Legacy generation: `isolation_level === 'session'` is the only proof.
    if (legacy !== 'session') return undefined;
  } else {
    if (scope === null || typeof scope !== 'object' || Array.isArray(scope)) return undefined;
    const dimensions = scope as Record<string, unknown>;
    for (const key of Object.keys(dimensions)) {
      if (key !== 'session_id' && key !== 'actor_id' && key !== 'assistant_id') return undefined;
    }
    if (dimensions.session_id !== sessionId) return undefined;
    if ('actor_id' in dimensions && dimensions.actor_id !== identity.actorId) return undefined;
    if ('assistant_id' in dimensions && dimensions.assistant_id !== identity.assistantId) return undefined;
  }
  return sessionId;
}

/** The outcome of scanning one search response for session sources. */
interface SummaryScan {
  hits: number;
  sessions: string[];
  rejected: number;
}

/**
 * Read session sources out of a search response. The envelope must be a
 * `records`/`results` array of `{record, …}` entries; entries without a
 * nested record object count as unusable hits, and the summary text itself is
 * never kept — only the validated session ids are.
 */
function summarySources(
  payload: unknown,
  space: string,
  identity: MemoryIdentity,
): SummaryScan {
  if (payload === null || typeof payload !== 'object') throw protocolError();
  const data = payload as Record<string, unknown>;
  const entries = Array.isArray(data.records)
    ? data.records
    : Array.isArray(data.results)
      ? data.results
      : undefined;
  if (entries === undefined) throw protocolError();
  let hits = 0;
  let rejected = 0;
  const sessions: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries.slice(0, SEARCH_TOP_K)) {
    if (entry === null || typeof entry !== 'object') throw protocolError();
    const record = (entry as Record<string, unknown>).record;
    if (record === null || typeof record !== 'object') {
      // A flat or alias-shaped entry: a claimed hit that proves no source.
      rejected += 1;
      continue;
    }
    if ((record as Record<string, unknown>).strategy_type !== SUMMARY_STRATEGY) continue;
    hits += 1;
    const source = sessionSourceOf(record as Record<string, unknown>, space, identity);
    if (source === undefined) {
      rejected += 1;
      continue;
    }
    if (!seen.has(source)) {
      seen.add(source);
      sessions.push(source);
    }
  }
  return { hits, sessions, rejected };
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
function eventText(event: SessionEvent): string | undefined {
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
      const args = typeof holder.arguments === 'string' ? holder.arguments : '';
      const parts = [name, args.trim() === '' ? '' : args].filter(Boolean);
      return parts.length ? parts.join(' ') : undefined;
    }
    case 'tool/result':
      return prefixed('tool');
    default:
      return undefined;
  }
}

/** Validate and normalize the tool arguments. */
function historyArgs(args: unknown): {
  query?: string;
  sessionId?: string;
  offset?: number;
  limit?: number;
} {
  const raw = args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  const query = typeof raw.query === 'string' ? truncateByCodePoints(raw.query.trim()) : '';
  let sessionId: string | undefined;
  if (raw.session_id !== undefined) {
    sessionId = validSessionId(typeof raw.session_id === 'string' ? raw.session_id.trim() : raw.session_id);
    if (sessionId === undefined) throw new Error('session_id must be a valid session id');
  }
  if (query === '' && sessionId === undefined) throw new Error('provide query or session_id');
  if (query !== '' && sessionId !== undefined)
    throw new Error('provide either query or session_id, not both');
  let offset: number | undefined;
  if (raw.offset !== undefined) {
    if (!Number.isSafeInteger(raw.offset) || (raw.offset as number) < 0)
      throw new Error('offset must be a non-negative integer');
    offset = raw.offset as number;
  }
  let limit: number | undefined;
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== 'number' || !Number.isInteger(raw.limit))
      throw new Error('limit must be an integer');
    limit = Math.min(MAX_WINDOW, Math.max(1, raw.limit));
  }
  return { query: query === '' ? undefined : query, sessionId, offset, limit };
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
async function readWindow(
  service: DshSessionPersistence,
  id: SessionId,
  history: HistoryReadAccess,
  signal: AbortSignal,
  request: { offset?: number; limit?: number; budget: number },
): Promise<WindowOutcome> {
  try {
    const stat = await service.stat(id, { signal, history });
    if (stat === undefined) return UNREADABLE;
    const handle = await service.open(id, 'read', { signal, history });
    try {
      signal.throwIfAborted();
      if (stat.header.createdAt !== handle.header.createdAt) return UNREADABLE;
      // A fork's inherited prefix may originate from another working
      // directory: the model-facing window starts at the child's own events.
      const floor = Math.max(0, handle.inheritedEventCount);
      const total = stat.eventCount ?? 0;
      const windowSize = Math.min(request.limit ?? DEFAULT_WINDOW, MAX_WINDOW);
      const start =
        request.offset === undefined
          ? Math.max(floor, total - windowSize)
          : Math.max(floor, request.offset);
      const count = Math.max(0, Math.min(windowSize, total - start));
      const events =
        count > 0 ? (await handle.read(start, count, { signal })).events : [];
      const projected: HistoryEventView[] = [];
      let budget = request.budget;
      let truncated = false;
      // Count every examined raw event, including skipped control events, so
      // paging advances by absolute raw positions rather than projected count.
      let scanned = 0;
      for (const event of events) {
        const original = eventText(event);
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

function sourceUnavailable(error: unknown): boolean {
  return error instanceof SessionHistoryUnavailableError ||
    error instanceof SessionIdentityError ||
    error instanceof SessionSeedPendingError ||
    error instanceof SessionPersistenceNotFoundError ||
    (error instanceof SessionStoreError && (error.status === 403 || error.status === 404));
}

/**
 * Run one `huawei_session_history` call: resolve and probe the caller, pin
 * the connection, locate candidate sessions (search by summary, or the given
 * id directly), read bounded windows, then re-confirm everything before the
 * result returns.
 */
async function runHistoryQuery(
  ctx: ToolContext,
  client: AgentArtsMemoryClient,
  config: ResolvedMemoryConfig,
  identities: SessionIdentities,
  journal: SessionJournal,
  args: unknown,
  exec: unknown,
): Promise<unknown> {
  const hostSignal = (exec as ToolExec | undefined)?.signal;
  // Parameter errors are plain errors: they surface as-is, never through the
  // transport taxonomy.
  const { query, sessionId, offset, limit } = historyArgs(args);
  try {
    hostSignal?.throwIfAborted();
    // The operator timeout governs the whole call — search, reads and the
    // re-confirmation — and the host's cancellation joins it.
    const signal = hostSignal
      ? AbortSignal.any([hostSignal, AbortSignal.timeout(config.timeoutMs)])
      : AbortSignal.timeout(config.timeoutMs);
    signal.throwIfAborted();

    const caller = callerOf(exec);
    if (caller.sessionId === undefined)
      throw new MemoryError('conflict', 'session history requires the calling session');
    if (caller.cwd === undefined)
      throw new MemoryError(
        'conflict',
        'session history requires the calling session working directory',
      );
    const identity = await within(identities.searchIdentity(caller.sessionId), signal);
    if (identity === undefined)
      throw new MemoryError(
        'conflict',
        'No memory identity is bound to this session; refusing to read history',
      );
    const service = persistenceOf(ctx, journal);
    if (service === undefined)
      throw new MemoryError(
        'conflict',
        'The session persistence service is not available for history reads',
      );
    // Pin the endpoint, Space and the actual credentials for the whole call.
    const connection = await within(client.captureReadConnection(signal), signal);
    const history: HistoryReadAccess = { connection, identity, cwd: caller.cwd };

    // Probe the caller with the same guard the reads use, before any search
    // or read: a caller whose stored Session is not verifiable under the
    // current identity and working directory reads nothing at all.
    const callerId = SessionId(caller.sessionId);
    const callerStat = await within(service.stat(callerId, { signal, history }), signal);
    if (callerStat === undefined ||
        (caller.createdAt !== undefined && callerStat.header.createdAt !== caller.createdAt))
      throw new MemoryError('conflict', 'The calling session is not verifiable for history reads');

    let candidateIds: string[];
    let unreadable = 0;
    let noMatchingSummary = false;
    if (sessionId !== undefined) {
      // A known id is read directly — no search request.
      candidateIds = [sessionId];
    } else {
      // One fixed summary search; the credential scope is decided by the
      // cloud, so no actor/assistant filter is used as authorization and no
      // failure is retried with a wider scope.
      const body = buildSearchBody({
        query,
        strategyType: SUMMARY_STRATEGY,
        topK: SEARCH_TOP_K,
        rerank: config.rerank,
      });
      let payload: unknown;
      try {
        payload = await within(client.searchMemories(body, signal, connection), signal);
      } catch (error) {
        signal.throwIfAborted();
        throw classifyFailure(error, 'session history search');
      }
      signal.throwIfAborted();
      const found = summarySources(payload, connection.target.space, identity);
      noMatchingSummary = found.hits === 0 && found.rejected === 0;
      unreadable += found.rejected;
      candidateIds = found.sessions;
    }

    const windows: Array<{ window: SessionWindow; createdAt: number }> = [];
    let budget = TOTAL_TEXT_CHARS;
    for (const sourceId of candidateIds.slice(0, MAX_SESSIONS)) {
      signal.throwIfAborted();
      if (budget === 0) break;
      const outcome = await within(
        readWindow(service, SessionId(sourceId), history, signal, { offset, limit, budget }),
        signal,
      );
      if ('unreadable' in outcome) {
        unreadable += 1;
        continue;
      }
      budget = outcome.budget;
      windows.push(outcome);
    }

    // Recheck every source after collecting the windows. A revocation during
    // another candidate's read should also discard a previously read window.
    const sessions: SessionWindow[] = [];
    for (const { window, createdAt } of windows) {
      try {
        const verify = await within(service.stat(SessionId(window.session_id), { signal, history }), signal);
        if (verify?.header.createdAt === createdAt) {
          sessions.push(window);
          continue;
        }
      } catch (error) {
        if (!sourceUnavailable(error)) throw error;
      }
      unreadable += 1;
    }
    if (windows.length) {
      const verify = await within(service.stat(callerId, { signal, history }), signal);
      if (verify?.header.createdAt !== callerStat.header.createdAt)
        throw new MemoryError('conflict', 'The calling session changed during the history read');
    }
    await within(client.confirmReadConnection(connection, signal), signal);
    if (!(await within(identities.confirmBinding(caller.sessionId, identity), signal)))
      throw new MemoryError(
        'conflict',
        'The memory identity of this session changed during the history read; refusing to return results',
      );
    const currentCaller = callerOf(exec);
    if (
      currentCaller.sessionId !== caller.sessionId ||
      currentCaller.cwd !== caller.cwd ||
      currentCaller.createdAt !== caller.createdAt
    )
      throw new MemoryError('conflict', 'The calling session changed during the history read');
    if (persistenceOf(ctx, journal) === undefined)
      throw new MemoryError(
        'conflict',
        'The session persistence service changed during the history read; refusing to return results',
      );
    signal.throwIfAborted();

    const output: HistoryOutput = { no_matching_summary: noMatchingSummary, unreadable, sessions };
    return output;
  } catch (error) {
    // The host's cancellation goes back unchanged; everything else keeps the
    // stable, leak-free taxonomy.
    const hostSignal = (exec as ToolExec | undefined)?.signal;
    if (hostSignal?.aborted) {
      if (error === hostSignal.reason) throw error;
      hostSignal.throwIfAborted();
    }
    throw error instanceof MemoryError ? error : classifyFailure(error, 'session history');
  }
}

/** The rendered text of one tool result. */
function renderHistory(value: unknown): string {
  const result = value as Partial<HistoryOutput>;
  if (result.no_matching_summary) return 'No matching session summary found. A known session ID can still be read directly.';
  const lines: string[] = [];
  for (const session of result.sessions ?? []) {
    lines.push(
      `Session ${session.session_id}: ${session.total_events} stored events, window at offset ${session.offset}.`,
    );
    for (const event of session.events) lines.push(`[${event.seq}] ${event.type} ${event.text}`);
    if (!session.events.length) lines.push('No events in this window.');
    if (session.truncated) lines.push('Some event text or events were omitted by the output limit.');
    if (session.previous_offset !== undefined) lines.push(`Previous offset: ${session.previous_offset}.`);
    if (session.next_offset !== undefined) lines.push(`Next offset: ${session.next_offset}.`);
  }
  if (result.unreadable) lines.push(`${result.unreadable} matching session(s) could not be read.`);
  return lines.length > 0 ? lines.join('\n') : 'No readable session history found.';
}

/**
 * Register the session-history tool.
 *
 * Registration happens only when this scope's `sessionPersistence` service is
 * live and owns the plugin's journal (the journal comparison, not the proxy
 * reference — Cordis hands out a different proxy per lookup); otherwise the
 * call returns `undefined` and the tool surface keeps its previous shape.
 * A registration that throws rolls back through the caller's teardown stack.
 *
 * @param ctx - Cordis plugin context
 * @param client - the shared AgentArts data-plane client
 * @param config - resolved configuration
 * @param identities - the plugin's platform-identity policy
 * @param journal - the journal of the persistence service this scope mounted
 * @returns one disposer that unregisters the tool, or `undefined` when the
 *          persistence service is not usable
 */
export function applySessionHistoryTool(
  ctx: ToolContext,
  client: AgentArtsMemoryClient,
  config: ResolvedMemoryConfig,
  identities: SessionIdentities,
  journal: SessionJournal,
): (() => void) | undefined {
  if (persistenceOf(ctx, journal) === undefined) return undefined;
  const dispose = ctx.tools.register({
    name: SESSION_HISTORY_TOOL_NAME,
    host: 'independent',
    description:
      'Read past DSH conversation history stored in the shared cloud memory space (Huawei Cloud AgentArts). ' +
      'With query, sessions are located through their stored summaries and the matching ones are read; ' +
      'with session_id (from an earlier result), that session is read directly. ' +
      `Each session returns one bounded window of events (default ${DEFAULT_WINDOW}, at most ${MAX_WINDOW}) ` +
      'with offsets for paging by session_id. Use this tool for prior AgentArts sessions and cite the session ID and event sequence.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: 'Topic to find past sessions by their stored summaries.',
        },
        session_id: {
          type: 'string',
          description: 'A known session id, from an earlier huawei_session_history result.',
        },
        offset: {
          type: 'integer',
          description: 'Event offset to start the window at; omit for the latest events.',
        },
        limit: {
          type: 'integer',
          description: `Integer events per window (default ${DEFAULT_WINDOW}); values outside 1-${MAX_WINDOW} are clamped to that range.`,
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['sessions', 'no_matching_summary', 'unreadable'],
        properties: {
          no_matching_summary: { type: 'boolean' },
          unreadable: { type: 'integer' },
          sessions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['session_id', 'offset', 'total_events', 'truncated', 'events'],
              properties: {
                session_id: { type: 'string' },
                offset: { type: 'integer' },
                total_events: { type: 'integer' },
                truncated: { type: 'boolean' },
                previous_offset: { type: 'integer' },
                next_offset: { type: 'integer' },
                events: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['seq', 'type', 'time', 'text'],
                    properties: {
                      seq: { type: 'integer' },
                      type: { type: 'string' },
                      time: { type: 'integer' },
                      text: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      render(_args: unknown, value: unknown) {
        return [{ type: 'text', text: renderHistory(value) }];
      },
    },
    execute: (args: unknown, exec: unknown) =>
      runHistoryQuery(ctx, client, config, identities, journal, args, exec),
  } satisfies ToolDefinition);
  return typeof dispose === 'function' ? dispose : () => {};
}
