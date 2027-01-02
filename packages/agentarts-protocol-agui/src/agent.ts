import { createHash, randomUUID } from 'node:crypto';
import { EventEncoder } from '@ag-ui/encoder';
import { EventType } from '@ag-ui/core';
import type { Event, RunAgentInput, RunFinishedOutcome, Interrupt, ToolMessage, TokenUsage, RunErrorEvent } from '@ag-ui/core';
import { InterruptSchema } from '@ag-ui/core/schemas';
import {
  ExecutionError, JsonResponse, MemoryProtocolStorage, ProtocolEventJournal, ProtocolHttpError, Response, StreamingResponse,
  authenticateProtocolSession, protocolAllowedHeaders, type ProtocolSessionOptions, protocolCors, protocolFailure, protocolOrigins, protocolSnapshot, requireIdentifier,
  protocolFingerprint, boundedInteger,
  type ProtocolAuthenticator, type ProtocolStorage, type RuntimeProtocol, type ExecutionPrincipal, type ProtocolHost,
} from '@huaweicloud/agentarts-sdk/sdk/runtime';
import { parseReplayTarget, textInput, type AguiReplayTarget } from './input.js';
import { aguiErrorDetail } from './error-detail.js';
import { executionFailure, terminalUsage } from './terminal.js';
import { AguiSession } from './session.js';
import {
  mergeHistoryEvents, historyRunCount, limitHistoryRuns, paginateHistory, parseHistoryPageIndex, parseHistoryPageSize, resolveHistoryPage,
  trimHistoryEvents, validateHistoryEvents, type AguiHistoryContext, type AguiHistoryPage, type AguiHistoryProvider,
  type AguiHistoryRequest,
} from './history.js';

export interface AguiAgentContext {
  readonly principal: ExecutionPrincipal;
  readonly signal: AbortSignal;
  readonly checkpoint: unknown;
  readonly resume: NonNullable<RunAgentInput['resume']>;
  readonly state: unknown;
  emit(event: Event): void;
  emitText(delta: string): void;
  saveCheckpoint(value: unknown): Promise<void>;
  callTool(name: string, args: unknown): string;
  toolResult(id: string, content: ToolMessage['content']): void;
  interrupt(interrupts: Interrupt[], checkpoint?: unknown): AguiAgentResult;
}
export interface AguiAgentResult { result?: unknown; outcome?: RunFinishedOutcome; usage?: TokenUsage[] }
export interface AguiAgentOptions extends ProtocolSessionOptions {
  /** Independent HTTP request limit, including open event streams. */
  maxRequests?: number;
  authenticate: ProtocolAuthenticator;
  allowedOrigins?: readonly string[];
  execute: (input: RunAgentInput, context: AguiAgentContext) => AguiAgentResult | void | Promise<AguiAgentResult | void>;
  storage?: ProtocolStorage;
  /**
   * Server-authoritative history source for the AgentArts extension
   * `GET {path}/history`. When omitted, the agent keeps its own per-thread
   * event log of completed and interrupted runs in `historyStorage` (or
   * `storage`). Providers return AG-UI events.
   */
  readHistory?: AguiHistoryProvider;
  /** Alias for `readHistory`. */
  history?: AguiHistoryProvider;
  /** Storage for the built-in event log; defaults to `storage`. */
  historyStorage?: ProtocolStorage;
  /** Maximum history entries (AG-UI events) kept in the built-in history; 0 keeps every entry. Defaults to 1000. */
  maxHistoryMessages?: number;
  /** Maximum encoded size of the built-in history; 0 keeps every entry. Defaults to 2 MiB. */
  maxHistoryBytes?: number;
  /**
   * Allow read-only replay of a retained run by `runId` without matching the
   * original input fingerprint. Intended for debugging; keep disabled in normal
   * deployments. Authentication and identity/session isolation are unchanged.
   */
  replayByRunId?: boolean;
  /**
   * Keep an active run executing when its HTTP connection closes. The run
   * remains attachable through the same threadId/runId until it finishes or is
   * explicitly stopped. Defaults to false, where a disconnect cancels the run.
   */
  detachOnDisconnect?: boolean;
  /**
   * Allow a request for the active thread/run to attach to the existing event
   * stream instead of returning 409. Fingerprint checks still apply unless
   * `replayByRunId` is also enabled.
   */
  attachRunning?: boolean;
  path?: string;
  namespace?: string;
  maxBodyBytes?: number;
  bodyTimeoutMs?: number;
  executionTimeoutMs?: number;
  maxOutputBytes?: number;
}
interface RunRecord {
  id: string;
  fingerprint: string;
  status: 'running' | 'finished' | 'failed';
  outcome?: RunFinishedOutcome;
  result?: unknown;
  usage?: TokenUsage[];
  failure?: RunErrorEvent;
  messages: RunAgentInput['messages'];
  state: unknown;
}
interface ThreadRecord { owner?: string; checkpoint?: unknown; interrupts: Interrupt[]; runs: RunRecord[] }
interface HistoryRecord { events: Event[] }
interface LiveRun {
  threadId: string;
  runId: string;
  fingerprint: string;
  cancel(): void;
  done: Promise<void>;
  journal: ProtocolEventJournal<Event>;
}
function compact(record: ThreadRecord): ThreadRecord {
  const snapshot = { ...record, runs: [...record.runs] };
  while (snapshot.runs.length > 1 && Buffer.byteLength(JSON.stringify(snapshot)) > 3 * 1024 * 1024) snapshot.runs.shift();
  return snapshot;
}
function overBudget(error: unknown): boolean {
  return error instanceof ExecutionError && (error.code === 'INPUT_LIMIT' || error.code === 'CAPACITY');
}

// Storage limits include node count and backend-specific byte budgets. Retry
// atomic writes with fewer old runs, never removing the current claim.
async function writeThread(storage: ProtocolStorage, scope: string, key: string,
  change: (previous: ThreadRecord | undefined) => ThreadRecord): Promise<void> {
  let keep = 8;
  for (;;) {
    try {
      await storage.update<ThreadRecord>(scope, key, previous => {
        const next = change(previous);
        keep = Math.min(keep, next.runs.length);
        return { ...next, runs: next.runs.slice(-keep) };
      });
      return;
    } catch (error) {
      if (!overBudget(error) || keep <= 1) throw error;
      keep--;
    }
  }
}
const eventWindowBytes = 512 * 1024;
// A reconnect must replay the run from its first event. The byte budget below
// follows maxOutputBytes, while this count keeps many small deltas attachable.
const eventWindowEvents = 8192;
const instances = new Map<string, Set<string>>();

/** A retention budget of 0 disables the limit; other values must be bounded. */
function historyLimit(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0 || value > 64 * 1024 * 1024)
    throw new RangeError(`${name} must be a bounded non-negative integer`);
  return value;
}

function hasMessagesField(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'messages');
}

async function executeRun(
  options: AguiAgentOptions,
  input: RunAgentInput,
  context: AguiAgentContext,
): Promise<AguiAgentResult | void> {
  const { signal } = context;
  try {
    return await options.execute(input, context);
  } catch (error) {
    // throwIfAborted() throws the reason directly. Node timers wrap it in an AbortError.
    // Only this run's cancellation should reach the normal cancelled-outcome path.
    const wrappedAbort =
      error instanceof Error && error.name === 'AbortError' && error.cause === signal.reason;
    if (signal.aborted && (error === signal.reason || wrappedAbort)) return;
    throw error;
  }
}

/** Public 409 envelope for an active thread. The identifiers support POST {path}/stop. */
export function activeRunConflict(threadId: string, runId: string, headers: Record<string, string>): JsonResponse {
  return new JsonResponse({
    statusCode: 409,
    content: { error: 'RUN_ALREADY_ACTIVE', threadId, runId },
    headers: { ...headers, 'cache-control': 'no-store' },
  });
}

class ActiveRunConflict extends Error {
  constructor(readonly threadId: string, readonly runId: string) { super('RUN_ALREADY_ACTIVE'); }
}

/** History contains the run input messages so AG-UI reducers can rebuild the conversation. */
function historyInput(input: RunAgentInput): RunAgentInput {
  return protocolSnapshot({
    threadId: input.threadId,
    runId: input.runId,
    messages: input.messages,
    tools: [],
    context: [],
  }, 4 * 1024 * 1024);
}

/** Only the recorded history copy gets the input; the live stream remains unchanged. */
function withHistoryInput(events: readonly Event[], input: RunAgentInput | undefined): Event[] {
  if (!input) return [...events];
  return events.map(event => event.type === EventType.RUN_STARTED ? { ...event, input } : event);
}

/** The same bounded snapshot the strict replay path has always returned. */
function replayEvents(threadId: string, run: RunRecord): Event[] {
  return [
    { type: EventType.RUN_STARTED, threadId, runId: run.id, protocolVersion: '1.0' },
    { type: EventType.MESSAGES_SNAPSHOT, messages: run.messages },
    { type: EventType.STATE_SNAPSHOT, snapshot: run.state },
    run.status === 'failed' ? run.failure ?? executionFailure()
      : { type: EventType.RUN_FINISHED, threadId, runId: run.id, outcome: run.outcome!, ...(run.usage ? { usage: run.usage } : {}), ...(run.result !== undefined ? { result: run.result } : {}) },
  ];
}

/** Full AG-UI producer: official event verification plus persisted, identity-scoped thread checkpoints. */
export function createAguiAgent(options: AguiAgentOptions): RuntimeProtocol {
  const path = options.path ?? '/ag-ui';
  const namespace = options.namespace ?? `agui:${path}`;
  const storage = options.storage ?? new MemoryProtocolStorage();
  const origins = protocolOrigins(options.allowedOrigins);
  const allowedHeaders = protocolAllowedHeaders(['authorization', 'content-type'], options.extraAllowedHeaders);
  const instance = randomUUID();
  instances.set(instance, new Set());
  let stopping = false;
  const claims = new Set<Promise<void>>();
  const live = new Map<string, LiveRun>();
  const encoder = new EventEncoder({ accept: 'text/event-stream' });
  boundedInteger(options.executionTimeoutMs ?? 120000, 'executionTimeoutMs', 2147483647);
  const maxOutputBytes = options.maxOutputBytes ?? 1024 * 1024;
  boundedInteger(maxOutputBytes, 'maxOutputBytes', 16 * 1024 * 1024);
  if (typeof options.authenticate !== 'function' || typeof options.execute !== 'function') throw new TypeError('authenticate and execute are required');
  if (options.replayByRunId !== undefined && typeof options.replayByRunId !== 'boolean')
    throw new TypeError('replayByRunId must be a boolean');
  if (options.detachOnDisconnect !== undefined && typeof options.detachOnDisconnect !== 'boolean')
    throw new TypeError('detachOnDisconnect must be a boolean');
  if (options.attachRunning !== undefined && typeof options.attachRunning !== 'boolean')
    throw new TypeError('attachRunning must be a boolean');
  const replayByRunId = options.replayByRunId === true;
  const detachOnDisconnect = options.detachOnDisconnect === true;
  const attachRunning = options.attachRunning === true;
  const historyPath = `${path}/history`;
  const stopPath = `${path}/stop`;
  const readHistory = options.readHistory ?? options.history;
  if (readHistory !== undefined && typeof readHistory !== 'function') throw new TypeError('readHistory must be a function');
  const historyStorage = options.historyStorage ?? storage;
  // One transcript lives in one storage record. Without a retention budget a
  // long conversation would exceed the record size limit and stop being
  // readable, so the oldest turns are dropped instead.
  const maxHistoryMessages = historyLimit(options.maxHistoryMessages, 1000, 'maxHistoryMessages');
  const maxHistoryBytes = historyLimit(options.maxHistoryBytes, 2 * 1024 * 1024, 'maxHistoryBytes');
  const historyLimits = { maxMessages: maxHistoryMessages, maxBytes: maxHistoryBytes };
  const scopeFor = (principal: ExecutionPrincipal, session: string | undefined) =>
    createHash('sha256').update(JSON.stringify([namespace, principal.tenantId, principal.subject, ...(session ? [session] : [])])).digest('hex');
  const historyScopeFor = (principal: ExecutionPrincipal, session: string | undefined) =>
    createHash('sha256').update(JSON.stringify([namespace, 'history', principal.tenantId, principal.subject, ...(session ? [session] : [])])).digest('hex');
  async function readStoredHistory(principal: ExecutionPrincipal, session: string | undefined,
    query: AguiHistoryRequest): Promise<AguiHistoryPage> {
    const record = await historyStorage.get<HistoryRecord>(historyScopeFor(principal, session), query.threadId);
    return paginateHistory(validateHistoryEvents(record?.events ?? []), query);
  }
  async function findRun(scope: string, target: AguiReplayTarget): Promise<{ run?: RunRecord; thread?: ThreadRecord }> {
    const thread = await storage.get<ThreadRecord>(scope, target.threadId);
    const run = thread?.runs?.find(candidate => candidate.id === target.runId);
    return { run, thread };
  }
  function replayResponse(threadId: string, run: RunRecord, headers: Record<string, string>): StreamingResponse {
    const replay = replayEvents(threadId, run);
    return new StreamingResponse((async function* () { for (const event of replay) yield encoder.encodeSSE(event); })(), {
      headers: { ...headers, 'cache-control': 'no-store' },
    });
  }
  /** A reconnect only observes the live run; closing this stream never cancels it. */
  function attachResponse(entry: LiveRun, headers: Record<string, string>, signal: AbortSignal): StreamingResponse {
    const events = entry.journal.subscribe(0, signal);
    const stream = (async function* () {
      try {
        for await (const event of events) yield encoder.encodeSSE(event);
      } catch {
        if (!signal.aborted)
          yield encoder.encodeSSE({ type: EventType.RUN_ERROR, message: 'Event history unavailable', code: 'HISTORY_LOST' });
      } finally {
        await events.return?.();
      }
    })();
    return new StreamingResponse(stream, {
      headers: { ...headers, 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
    });
  }
  function warnOnFingerprintMismatch(raw: unknown, run: RunRecord, logger: ProtocolHost['logger']): void {
    if (!hasMessagesField(raw)) return;
    try {
      const candidate = textInput(raw, () => {}, true);
      if (protocolFingerprint(candidate) !== run.fingerprint)
        logger.warn('AG-UI replayed a run with a mismatched input fingerprint');
    } catch {
      // Replay deliberately accepts input that is not a complete AG-UI request.
    }
  }
  // The built-in event log is separate from run retention, so deleting old
  // runs for size never truncates the conversation. It is also best-effort:
  // failing to update history must not change the outcome of a completed run.
  // Storage enforces its own node/size budget on the whole record. Re-sent
  // conversations repeat inside every recorded RUN_STARTED.input, so the
  // retention limits alone cannot keep the record writable: when a write is
  // rejected, retry with fewer retained runs — never dropping the newest run
  // and its terminal event — so history keeps recording instead of freezing.
  async function saveHistory(logger: ProtocolHost['logger'], principal: ExecutionPrincipal, session: string | undefined,
    threadId: string, events: readonly Event[], input?: RunAgentInput): Promise<void> {
    if (readHistory || !events.length) return;
    const recorded = withHistoryInput(events, input);
    let keep: number | undefined;
    let mergedRuns = 0;
    for (;;) {
      try {
        await historyStorage.update<HistoryRecord>(historyScopeFor(principal, session), threadId, previous => {
          const merged = trimHistoryEvents(mergeHistoryEvents(previous?.events ?? [], recorded), historyLimits);
          mergedRuns = historyRunCount(merged);
          return { events: keep === undefined ? merged : limitHistoryRuns(merged, keep) };
        });
        return;
      } catch (error) {
        if (!overBudget(error)) break;
        if (keep === undefined) keep = Math.max(1, mergedRuns - 1);
        else if (keep <= 1) break;
        else keep--;
      }
    }
    logger.warn('AG-UI history could not be persisted');
  }
  return {
    routes: [
      { path, methods: ['POST', 'OPTIONS'] },
      { path: historyPath, methods: ['GET', 'OPTIONS'] },
      { path: stopPath, methods: ['POST', 'OPTIONS'] },
    ],
    authentication: { authenticate: options.authenticate, protocol: 'ag-ui' },
    maxRequests: options.maxRequests,
    async shutdown() {
      stopping = true;
      await Promise.all(claims);
      const active = [...live.values()]; for (const run of active) run.cancel();
      await Promise.all(active.map(run => run.done)); instances.delete(instance);
    },
    async handle(request, host) {
      let cors: Record<string, string> = {};
      try {
        const historyRequest = request.path === historyPath;
        const stopRequest = request.path === stopPath;
        cors = protocolCors(request, origins, historyRequest ? ['GET'] : ['POST'], allowedHeaders);
        if (request.method === 'OPTIONS') return new Response({ statusCode: 204, headers: cors });
        if (stopping) throw new ProtocolHttpError(503, 'SHUTTING_DOWN', 'Agent is shutting down');
        const { principal, session: sessionScope } = await authenticateProtocolSession(request, options.authenticate, options.resolveSessionScope, 'ag-ui');
        const scope = scopeFor(principal, sessionScope);
        if (stopRequest) {
          const raw = await request.json(options.maxBodyBytes, options.bodyTimeoutMs);
          if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
            throw new ProtocolHttpError(400, 'INVALID_INPUT', 'Invalid stop input');
          const body = raw as Record<string, unknown>;
          const threadId = requireIdentifier(body.threadId, 'threadId');
          const runId = requireIdentifier(body.runId, 'runId');
          const local = `${scope}:${threadId}`;
          const active = live.get(local);
          if (active && active.runId === runId) {
            active.cancel();
            await active.done;
            const record = await storage.get<ThreadRecord>(scope, threadId);
            const final = record?.runs?.find(run => run.id === runId);
            if (final?.status === 'finished' && final.outcome?.type === 'cancelled') {
              return new JsonResponse({
                content: {
                  request_id: randomUUID(), ok: true, data: { result: {
                    event_type: 'agui.stop_result', threadId, runId, success: true, outcome: { type: 'cancelled' },
                  } },
                },
                headers: { ...cors, 'cache-control': 'no-store' },
              });
            }
          }
          const record = await storage.get<ThreadRecord>(scope, threadId);
          const run = record?.runs?.find(candidate => candidate.id === runId);
          if (!run) throw new ProtocolHttpError(404, 'RUN_NOT_FOUND', 'Run not found');
          return new JsonResponse({
            content: {
              request_id: randomUUID(), ok: false, data: { result: {
                event_type: 'agui.stop_result', success: false, message: 'No active run',
              } },
            },
            headers: { ...cors, 'cache-control': 'no-store' },
          });
        }
        if (historyRequest) {
          const url = new URL(request.url ?? request.path, 'http://localhost');
          const threadIds = url.searchParams.getAll('threadId');
          if (threadIds.length !== 1)
            throw new ProtocolHttpError(400, 'INVALID_INPUT', 'Invalid threadId', {}, [
              aguiErrorDetail(['threadId'], 'invalid_value', 'Exactly one threadId is required'),
            ]);
          const threadId = requireIdentifier(threadIds[0], 'threadId');
          const pageIndices = url.searchParams.getAll('pageIdx');
          if (pageIndices.length > 1) throw new ProtocolHttpError(400, 'INVALID_PAGE', 'Duplicate pageIdx');
          const pageSizes = url.searchParams.getAll('pageSize');
          if (pageSizes.length > 1) throw new ProtocolHttpError(400, 'INVALID_PAGE_SIZE', 'Duplicate pageSize');
          const query: AguiHistoryRequest = {
            threadId, pageIdx: parseHistoryPageIndex(pageIndices[0] ?? null),
            pageSize: parseHistoryPageSize(pageSizes[0] ?? null),
          };
          const context: AguiHistoryContext = { principal, signal: request.signal, ...(sessionScope ? { session: sessionScope } : {}) };
          if (request.signal.aborted) throw new ProtocolHttpError(408, 'REQUEST_ABORTED', 'Request aborted');
          let result;
          try {
            result = readHistory ? await readHistory(query, context) : await readStoredHistory(principal, sessionScope, query);
          } catch (error) {
            if (request.signal.aborted) throw new ProtocolHttpError(408, 'REQUEST_ABORTED', 'Request aborted');
            throw error;
          }
          const page = resolveHistoryPage(result, query);
          return new JsonResponse({
            content: { messages: page.messages, pageIdx: query.pageIdx, pageSize: query.pageSize, totalPages: page.totalPages },
            headers: { ...cors, 'cache-control': 'no-store' },
          });
        }
        const raw = await request.json(options.maxBodyBytes, options.bodyTimeoutMs);
        // A replay lookup runs before the strict input validation so a client can
        // query a retained run without resending the original request.
        let knownThread: ThreadRecord | undefined;
        let knownThreadId: string | undefined;
        if (replayByRunId) {
          const target = parseReplayTarget(raw);
          if (target) {
            const found = await findRun(scope, target);
            knownThread = found.thread;
            knownThreadId = target.threadId;
            if (found.run) {
              if (found.run.status === 'running') {
                const active = live.get(`${scope}:${target.threadId}`);
                if (attachRunning && active?.runId === found.run.id) {
                  warnOnFingerprintMismatch(raw, found.run, host.logger);
                  return attachResponse(active, cors, request.signal);
                }
                throw new ProtocolHttpError(409, 'RUN_INTERRUPTED', 'Interrupted execution requires a new run id');
              }
              warnOnFingerprintMismatch(raw, found.run, host.logger);
              return replayResponse(target.threadId, found.run, cors);
            }
            if (!hasMessagesField(raw)) throw new ProtocolHttpError(404, 'RUN_NOT_FOUND', 'Run not found');
          }
        }
        const input = textInput(raw, message => host.logger.warn(message), true);
        requireIdentifier(input.threadId, 'threadId'); requireIdentifier(input.runId, 'runId');
        const key = input.threadId;
        const local = `${scope}:${key}`;
        const fingerprint = protocolFingerprint(input);
        const active = live.get(local);
        if (active) {
          if (!attachRunning || active.runId !== input.runId)
            return activeRunConflict(key, active.runId, cors);
          if (active.fingerprint !== fingerprint) {
            if (!replayByRunId)
              throw new ProtocolHttpError(409, 'RUN_CONFLICT', 'Run id already used with different input');
            host.logger.warn('AG-UI replayed a run with a mismatched input fingerprint');
          }
          return attachResponse(active, cors, request.signal);
        }
        // Reuse the record read by the lookup instead of reading it twice.
        const previous = knownThreadId === key ? knownThread : await storage.get<ThreadRecord>(scope, key);
        const old = previous?.runs?.find(run => run.id === input.runId);
        if (old) {
          if (old.fingerprint !== fingerprint) {
            if (!replayByRunId) throw new ProtocolHttpError(409, 'RUN_CONFLICT', 'Run id already used with different input');
            host.logger.warn('AG-UI replayed a run with a mismatched input fingerprint');
          }
          if (old.status === 'running') throw new ProtocolHttpError(409, 'RUN_INTERRUPTED', 'Interrupted execution requires a new run id');
          return replayResponse(input.threadId, old, cors);
        }
        const openInterrupts = previous?.interrupts ?? [];
        const resumeEntries = input.resume ?? [];
        const supplied = new Map(resumeEntries.map(entry => [entry.interruptId, entry]));
        if (supplied.size !== resumeEntries.length) {
          const seen = new Set<string>();
          const duplicateIndex = resumeEntries.findIndex((entry) => {
            if (seen.has(entry.interruptId)) return true;
            seen.add(entry.interruptId);
            return false;
          });
          throw new ProtocolHttpError(400, 'INVALID_RESUME', 'Duplicate resume entries', {}, [
            aguiErrorDetail(['resume', duplicateIndex], 'duplicate_interrupt', 'Duplicate resume entries'),
          ]);
        }
        for (const interrupt of openInterrupts) {
          const answer = supplied.get(interrupt.id);
          if (!answer)
            throw new ProtocolHttpError(400, 'INCOMPLETE_RESUME', 'Every pending interrupt needs an explicit answer', {}, [
              aguiErrorDetail(['resume', interrupt.id], 'missing_interrupt', 'Every pending interrupt needs an explicit answer'),
            ]);
          if (answer.status === 'resolved' && interrupt.expiresAt && Number.isFinite(Date.parse(interrupt.expiresAt)) && Date.parse(interrupt.expiresAt) <= Date.now())
            throw new ProtocolHttpError(400, 'EXPIRED_INTERRUPT', 'Expired interrupt must be cancelled', {}, [
              aguiErrorDetail(['resume', interrupt.id], 'expired_interrupt', 'Expired interrupt must be cancelled'),
            ]);
        }
        if ([...supplied.keys()].some(id => !openInterrupts.some(interrupt => interrupt.id === id))) host.logger.warn('AG-UI ignored unknown resume entries');
        let claimedPrior = previous;
        if (stopping) throw new ProtocolHttpError(503, 'SHUTTING_DOWN', 'Agent is shutting down');
        const lease = host.acquireSlot();
        const controller = new AbortController();
        const journal = new ProtocolEventJournal<Event>(eventWindowEvents, Math.max(eventWindowBytes, maxOutputBytes));
        let done!: () => void;
        const finished = new Promise<void>(resolve => { done = resolve; });
        let releaseClaim!: () => void;
        const claim = new Promise<void>(resolve => { releaseClaim = resolve; });
        claims.add(claim);
        try {
          await writeThread(storage, scope, key, record => {
            if ((record?.owner && instances.has(record.owner) && !instances.get(record.owner)!.has(local)) || live.has(local)) {
              const activeRunId = live.get(local)?.runId
                ?? record?.runs.filter(run => run.status === 'running').at(-1)?.id
                ?? record?.runs.at(-1)?.id;
              if (activeRunId !== undefined) throw new ActiveRunConflict(key, activeRunId);
              throw new ProtocolHttpError(409, 'RUN_ALREADY_ACTIVE', 'Thread already active');
            }
            if (record?.runs.some(run => run.id === input.runId)) throw new ProtocolHttpError(409, 'RUN_ALREADY_EXISTS', 'Run id already claimed');
            for (const pending of record?.interrupts ?? []) {
              const answer = supplied.get(pending.id);
              if (!answer)
                throw new ProtocolHttpError(400, 'INCOMPLETE_RESUME', 'Every pending interrupt needs an explicit answer', {}, [
                  aguiErrorDetail(['resume', pending.id], 'missing_interrupt', 'Every pending interrupt needs an explicit answer'),
                ]);
              if (answer.status === 'resolved' && pending.expiresAt && Date.parse(pending.expiresAt) <= Date.now())
                throw new ProtocolHttpError(400, 'EXPIRED_INTERRUPT', 'Expired interrupt must be cancelled', {}, [
                  aguiErrorDetail(['resume', pending.id], 'expired_interrupt', 'Expired interrupt must be cancelled'),
                ]);
            }
            claimedPrior = record;
            return compact({ ...record, owner: instance, interrupts: record?.interrupts ?? [], runs: [...(record?.runs ?? []).slice(-7), {
              id: input.runId, fingerprint, status: 'running', messages: input.messages, state: input.state ?? record?.runs.at(-1)?.state ?? {},
            }] });
          });
        } catch (error) {
          claims.delete(claim); releaseClaim(); lease.release();
          if (error instanceof ActiveRunConflict) return activeRunConflict(error.threadId, error.runId, cors);
          throw error;
        }
        for (const failed of instances.values()) failed.delete(local);
        if (input.state === undefined) input.state = claimedPrior?.runs.at(-1)?.state ?? {};
        input.resume = [...supplied.values()].filter(entry => claimedPrior?.interrupts.some(interrupt => interrupt.id === entry.interruptId));
        live.set(local, { threadId: key, runId: input.runId, fingerprint, cancel: () => controller.abort(), done: finished, journal });
        claims.delete(claim); releaseClaim();
        const events = journal.subscribe(0, request.signal);
        const cancel = () => controller.abort();
        if (!detachOnDisconnect) request.signal.addEventListener('abort', cancel, { once: true });
        if (stopping || (!detachOnDisconnect && request.signal.aborted)) cancel();
        const timeout = setTimeout(cancel, options.executionTimeoutMs ?? 120000); timeout.unref();
        void (async () => {
          let session: AguiSession | undefined;
          let checkpoint = claimedPrior?.checkpoint;
          let requestedInterrupt: Interrupt[] | undefined;
          let final: RunRecord;
          let terminal: Event | undefined;
          let outputBytes = 0;
          const runEvents: Event[] = [];
          let historyRunInput: RunAgentInput | undefined;
          if (!readHistory) {
            try { historyRunInput = historyInput(input); }
            catch { host.logger.warn('AG-UI history input could not be captured'); }
          }
          try {
            session = new AguiSession(input, event => {
              outputBytes += Buffer.byteLength(JSON.stringify(event));
              if (outputBytes > maxOutputBytes) throw new Error('Run output limit');
              runEvents.push(event);
              if (event.type === 'RUN_FINISHED' || event.type === 'RUN_ERROR') {
                terminal = protocolSnapshot(event, eventWindowBytes);
              } else journal.publish(event);
            });
            const skippedExecution = controller.signal.aborted;
            const result = skippedExecution ? undefined : await executeRun(options, input, {
              principal, signal: controller.signal, get checkpoint() { return checkpoint; }, resume: input.resume ?? [],
              get state() { return session!.state; },
              emit: event => session!.emit(event), emitText: delta => session!.text(delta),
              async saveCheckpoint(value) {
                checkpoint = protocolSnapshot(value, 256 * 1024);
                await storage.update<ThreadRecord>(scope, key, record => {
                  if (!record || record.owner !== instance) throw new Error('Lost thread ownership');
                  return { ...record, checkpoint };
                });
              },
              callTool(name, args) {
                if (!input.tools.some(tool => tool.name === name)) throw new Error('Tool is not advertised');
                const id = randomUUID();
                session!.emit({ type: EventType.TOOL_CALL_START, toolCallId: id, toolCallName: name });
                session!.emit({ type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: JSON.stringify(protocolSnapshot(args)) });
                session!.emit({ type: EventType.TOOL_CALL_END, toolCallId: id });
                return id;
              },
              toolResult(id, content) { session!.emit({ type: EventType.TOOL_CALL_RESULT, toolCallId: id, messageId: randomUUID(), content }); },
              interrupt(interrupts, value) {
                requestedInterrupt = interrupts.map(item => InterruptSchema.parse(item));
                if (!requestedInterrupt.length || new Set(requestedInterrupt.map(item => item.id)).size !== requestedInterrupt.length) throw new Error('Interrupt ids must be nonempty and unique');
                if (value !== undefined) checkpoint = protocolSnapshot(value, 256 * 1024);
                return { outcome: { type: 'interrupt', interrupts: requestedInterrupt } };
              },
            });
            const outcome: RunFinishedOutcome = controller.signal.aborted ? { type: 'cancelled' } : requestedInterrupt ? { type: 'interrupt', interrupts: requestedInterrupt } : result?.outcome ?? { type: 'success' };
            if (outcome.type === 'interrupt') {
              outcome.interrupts = outcome.interrupts.map(item => InterruptSchema.parse(item));
              if (!outcome.interrupts.length || new Set(outcome.interrupts.map(item => item.id)).size !== outcome.interrupts.length) throw new Error('Invalid interrupt identities');
            }
            const resultValue = result?.result === undefined ? undefined : protocolSnapshot(result.result, 1024 * 1024);
            // Verify before committing success; buffer the terminal until the durable write succeeds.
            const usageFields = terminalUsage(result?.usage);
            await session.finish(outcome, outcome.type !== 'cancelled' ? resultValue : undefined, usageFields.usage);
            final = { id: input.runId, fingerprint, status: 'finished', outcome, ...usageFields, ...(resultValue !== undefined && outcome.type !== 'cancelled' ? { result: resultValue } : {}), messages: session.messages, state: session.state };
            await writeThread(storage, scope, key, record => {
              if (!record || record.owner !== instance) throw new Error('Lost thread ownership');
              return compact({ ...record, owner: undefined, checkpoint, interrupts: skippedExecution ? record.interrupts : outcome.type === 'interrupt' ? outcome.interrupts : [], runs: record.runs.map(run => run.id === input.runId ? final : run) });
            });
            await saveHistory(host.logger, principal, sessionScope, input.threadId, runEvents, historyRunInput);
            journal.publish(terminal!);
          } catch (error) {
            instances.get(instance)?.add(local);
            await session?.fail(executionFailure(error)).catch(() => {});
            // Only expose a verified, size-checked failure. Never reuse a buffered success.
            let failure = terminal?.type === EventType.RUN_ERROR ? terminal : executionFailure();
            const saveFailure = (minimal: boolean) => writeThread(storage, scope, key, record => {
              if (!record || record.owner !== instance) throw new Error('Lost thread ownership');
              const runs = record.runs.map(run => {
                if (run.id !== input.runId) return run;
                // The original running record already fit, even if no optional detail can fit now.
                if (minimal) return { ...run, status: 'failed' as const };
                return { ...run, status: 'failed' as const, failure,
                  messages: session?.messages ?? input.messages, state: session?.state ?? input.state ?? {} };
              });
              return compact({ ...record, owner: undefined, ...(minimal ? {} : { checkpoint }), runs });
            });
            try {
              await saveFailure(false);
            } catch (writeError) {
              failure = executionFailure();
              try {
                if (!overBudget(writeError)) throw writeError;
                await saveFailure(true);
              } catch {
                host.logger.warn('AG-UI failure could not be persisted');
              }
            }
            if (session && runEvents.some(event => event.type === EventType.RUN_STARTED)) {
              if (!runEvents.some(event => event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR))
                runEvents.push(protocolSnapshot(failure, eventWindowBytes));
              await saveHistory(host.logger, principal, sessionScope, input.threadId, runEvents, historyRunInput);
            }
            journal.publish(failure);
          } finally {
            session?.dispose(); clearTimeout(timeout); request.signal.removeEventListener('abort', cancel);
            lease.release(); live.delete(local); journal.finish(); done();
          }
        })();
        const stream = (async function* () {
          try { for await (const event of events) yield encoder.encodeSSE(event); }
          catch { if (!request.signal.aborted) yield encoder.encodeSSE({ type: EventType.RUN_ERROR, message: 'Event history unavailable', code: 'HISTORY_LOST' }); }
          finally {
            await events.return?.();
            if (!detachOnDisconnect && live.has(local)) { cancel(); await finished; }
          }
        })();
        const owned: AsyncIterableIterator<string> = {
          [Symbol.asyncIterator]() { return this; }, next: () => stream.next(),
          async return() {
            await events.return?.();
            if (!detachOnDisconnect) { cancel(); await finished; }
            return stream.return();
          },
        };
        return new StreamingResponse(owned, { headers: { ...cors, 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
      } catch (error) { const failure = protocolFailure(error); Object.assign(failure.headers, cors); throw failure; }
    },
  };
}
