import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  authenticateProtocol,
  boundedInteger,
  ConcurrencyLimitError,
  makeProtocolRequest,
  ProtocolHttpError,
  type AgentArtsRuntimeApp,
  type ProtocolAuthenticator,
  type ProtocolRegistration,
  type SlotLease,
} from '@huaweicloud/agentarts-sdk/sdk/runtime';
import {
  createPlaygroundDiagnosticRedactor,
  redactPlaygroundDiagnostic,
  type ManagedAgentChatEvent,
} from '@huaweicloud/agentarts-sdk/sdk/service';
import type {
  ManagedChatCallbackEvent,
  ManagedChatCallbacks,
  ManagedChatContext,
  ManagedChatExecution,
  ManagedChatResumedStream,
} from './contract.js';
import {
  parseChatRequest,
  parseInterruptRequest,
  parsePageIndex,
  createPlaygroundRequestParser,
  type PlaygroundLimits,
  validateChatEvent,
  validateHistoryPage,
  validateInterruptResponse,
  validateResumedTurnId,
} from './validation.js';

export interface ManagedChatHttpOptions extends ManagedChatCallbacks {
  authenticate: ProtocolAuthenticator;
  /** Per-host array limits. Zero allows only omitted or empty arrays. */
  playgroundLimits?: PlaygroundLimits;
  /** Public messages keyed by Adapter error code for Playground failures before SSE starts. */
  playgroundErrorMessages?: Readonly<Record<string, string>>;
  /** Per-route HTTP capacity in addition to the runtime's execution slots. */
  maxRequests?: number;
  /** Time between idle chat heartbeats in milliseconds. Defaults to 10 seconds. */
  heartbeatMs?: number;
  /** Answer timeout without executionDone when Playground is mounted. Defaults to 5 minutes. */
  playgroundQuestionTimeoutMs?: number;
  /**
   * Trust the upstream managed gateway to have already authenticated the caller.
   *
   * Default `false` (direct mode): the container requires and validates the
   * client's original `Authorization` and IAM signature headers before invoking
   * `authenticate`.
   *
   * When `true` (managed-gateway mode): inbound requests are assumed to arrive
   * from a trusted managed gateway that already authenticated the client, so the
   * original `Authorization` and IAM signature headers are neither required nor
   * parsed. `authenticate` is still called and must return a valid
   * `ExecutionPrincipal`; a rejection still yields `401`. The deployment owns
   * this trust boundary — the option never produces or infers an identity from
   * session or user headers.
   */
  trustedGateway?: boolean;
}

type Route = 'completions' | 'interrupt' | 'history' | 'playground';
type Frame = { id?: string; event: string; data: unknown };

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function writeFrame(res: ServerResponse, frame: Frame, redact?: (text: string) => string): boolean {
  const data =
    frame.event === 'chat.error' && redact
      ? redactPlaygroundDiagnostic(frame.data, redact)
      : frame.data;
  const text =
    (frame.id === undefined ? '' : `id: ${frame.id}\n`) +
    `event: ${frame.event}\ndata: ${JSON.stringify(data)}\n\n`;
  if (!res.headersSent) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    });
  }
  return res.write(text);
}

async function sendFrame(
  res: ServerResponse,
  frame: Frame,
  signal: AbortSignal,
  redact?: (text: string) => string,
): Promise<void> {
  signal.throwIfAborted();
  if (!writeFrame(res, frame, redact)) await once(res, 'drain', { signal });
}

/** Stop waiting for a callback on disconnect even if its data source ignores cancellation. */
function whileConnected<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function endsChat(frame: ManagedAgentChatEvent): boolean {
  if (frame.event === 'chat.interrupt_result') {
    return (
      frame.data.success && (frame.data.intent === 'cancel' || frame.data.intent === 'supplement')
    );
  }
  return (
    frame.event === 'chat.final' ||
    frame.event === 'chat.error' ||
    frame.event === 'chat.ask_user_question'
  );
}

type ChatSource =
  AsyncIterable<ManagedChatCallbackEvent> | ManagedChatExecution | ManagedChatResumedStream;

interface TrackedTurn {
  scope: string;
  turnId: string;
  redact?: (text: string) => string;
  pending?: PendingQuestion;
  hasExecutionDone?: boolean;
  finished?: boolean;
}

interface PendingQuestion {
  id: string;
  adapterId: string;
  adapterKey: string;
  aliasKey?: string;
  turn: TrackedTurn;
  cancel: () => void;
  answerable: boolean;
  expiresAt?: number;
  timer?: NodeJS.Timeout;
}

interface QuestionRegistry {
  questions: Map<string, PendingQuestion>;
  aliases: Map<string, PendingQuestion>;
  limit: number;
  timeoutMs: number;
}

function questionScope({ principal, sessionId }: ManagedChatContext): string {
  return JSON.stringify([principal.tenantId, principal.subject, sessionId]);
}

function questionKey(scope: string, id: string): string {
  return JSON.stringify([scope, id]);
}

function forgetPendingQuestion(store: QuestionRegistry, question: PendingQuestion) {
  clearTimeout(question.timer);
  if (store.questions.get(question.adapterKey) === question) {
    store.questions.delete(question.adapterKey);
  }
  if (question.aliasKey && store.aliases.get(question.aliasKey) === question) {
    store.aliases.delete(question.aliasKey);
  }
  if (question.turn.pending === question) question.turn.pending = undefined;
}

function finishTrackedTurn(store: QuestionRegistry, turn: TrackedTurn) {
  turn.finished = true;
  if (turn.pending) forgetPendingQuestion(store, turn.pending);
}

function expireQuestion(store: QuestionRegistry, question: PendingQuestion) {
  if (store.questions.get(question.adapterKey) !== question) return;
  finishTrackedTurn(store, question.turn);
  question.cancel();
}

function expireDueQuestion(store: QuestionRegistry, question: PendingQuestion): boolean {
  if (question.expiresAt === undefined || question.expiresAt > Date.now()) return false;
  expireQuestion(store, question);
  return true;
}

function publishQuestion(
  store: QuestionRegistry,
  turn: TrackedTurn,
  adapterId: string,
  cancel: () => void,
  answerable: boolean,
): string {
  if (turn.pending && expireDueQuestion(store, turn.pending)) {
    throw new Error('Managed Chat question has expired');
  }
  if (turn.pending?.adapterId === adapterId) {
    turn.pending.answerable ||= answerable;
    return turn.pending.id;
  }
  if (turn.pending) forgetPendingQuestion(store, turn.pending);
  if (store.questions.size >= store.limit) {
    for (const question of store.questions.values()) expireDueQuestion(store, question);
  }
  if (turn.finished || store.questions.size >= store.limit) {
    throw new Error('Cannot retain the Managed Chat question');
  }
  const id = turn.redact ? `playground-question-${randomUUID()}` : adapterId;
  const adapterKey = questionKey(turn.scope, adapterId);
  const aliasKey = id === adapterId ? undefined : questionKey(turn.scope, id);
  for (const key of aliasKey ? [adapterKey, aliasKey] : [adapterKey]) {
    const existing = store.questions.get(key) ?? store.aliases.get(key);
    if (existing && !expireDueQuestion(store, existing)) {
      throw new Error('Duplicate Managed Chat question ID');
    }
  }
  const question: PendingQuestion = {
    id,
    adapterId,
    adapterKey,
    aliasKey,
    turn,
    cancel,
    answerable,
  };
  if (!turn.hasExecutionDone) {
    question.expiresAt = Date.now() + store.timeoutMs;
    question.timer = setTimeout(() => expireQuestion(store, question), store.timeoutMs).unref();
  }
  store.questions.set(adapterKey, question);
  if (aliasKey) store.aliases.set(aliasKey, question);
  turn.pending = question;
  return question.id;
}

interface ChatLifecycle {
  transportSignal: AbortSignal;
  cancelExecution(): void;
  keepExecution(done: Promise<void>): void;
}

async function serveChat(
  res: ServerResponse,
  ctx: ManagedChatContext,
  begin: () => ChatSource | Promise<ChatSource>,
  lease: SlotLease | undefined,
  heartbeatMs: number,
  lifecycle: ChatLifecycle,
  tracking?: { store: QuestionRegistry; turn: TrackedTurn; answer?: PendingQuestion },
): Promise<void> {
  const { transportSignal } = lifecycle;
  let outputContext = ctx;
  let accepted = false;
  let awaitingAnswer = false;
  // A detached execution can outlive the HTTP response, e.g. while waiting for an answer.
  let streamLease = lease;
  const opened = Promise.resolve()
    .then(begin)
    .then((source) => {
      accepted = true;
      // A rejected answer leaves the original question available for retry.
      if (tracking?.answer) forgetPendingQuestion(tracking.store, tracking.answer);
      if (!('events' in source)) {
        return source[Symbol.asyncIterator]();
      }
      const iterate = Symbol.asyncIterator in source ? source[Symbol.asyncIterator] : undefined;
      if (!('executionDone' in source) && typeof iterate === 'function') {
        // An existing iterable may also have application-specific metadata fields.
        return iterate.call(source) as AsyncIterator<ManagedChatCallbackEvent>;
      }
      if (source.executionDone !== undefined) {
        const done = source.executionDone;
        lifecycle.keepExecution(lease ? done.then(lease.release, lease.release) : done);
        streamLease = undefined;
        if (tracking && lease) {
          tracking.turn.hasExecutionDone = true;
          const finish = () => finishTrackedTurn(tracking.store, tracking.turn);
          void done.then(finish, finish);
        }
      }
      if (!lease && 'turnId' in source) {
        // The Adapter resolved the question ID to its owning turn.
        const requestId = validateResumedTurnId(source.turnId);
        if (tracking && requestId !== tracking.turn.turnId) {
          throw new Error('Managed Chat answer returned a different turn');
        }
        outputContext = { ...ctx, requestId };
      }
      return source.events[Symbol.asyncIterator]();
    });

  let pendingNext: Promise<IteratorResult<ManagedChatCallbackEvent>> | undefined;
  let heartbeat: NodeJS.Timeout | undefined;

  try {
    const iterator = await whileConnected(opened, transportSignal);
    const { sessionId, requestId: adapterRequestId } = outputContext;
    const requestId =
      tracking?.answer && tracking.turn.redact ? tracking.turn.turnId : adapterRequestId;
    const correlation = { session_id: sessionId, request_id: requestId };
    heartbeat = setInterval(() => {
      if (
        !transportSignal.aborted &&
        !res.destroyed &&
        !res.writableEnded &&
        !res.writableNeedDrain
      ) {
        writeFrame(res, { id: requestId, event: 'keepalive', data: correlation });
      }
    }, heartbeatMs);
    heartbeat.unref();
    for (;;) {
      pendingNext = Promise.resolve(iterator.next());
      const item = await whileConnected(pendingNext, transportSignal);
      if (item.done) throw new Error('Managed Chat stream ended before a terminal event');
      const frame = validateChatEvent(item.value, outputContext);
      if (frame.id === adapterRequestId) frame.id = requestId;
      if (
        tracking &&
        (frame.event === 'chat.ask_user_question' || frame.event === 'chat.invocation_paused')
      ) {
        frame.data.request_id = publishQuestion(
          tracking.store,
          tracking.turn,
          frame.data.request_id,
          lifecycle.cancelExecution,
          frame.event === 'chat.ask_user_question',
        );
      } else if ('request_id' in frame.data && frame.data.request_id === adapterRequestId) {
        frame.data.request_id = requestId;
      }
      await sendFrame(res, frame, transportSignal, tracking?.turn.redact);
      awaitingAnswer = frame.event === 'chat.ask_user_question';
      if (endsChat(frame)) break;
      heartbeat.refresh();
    }
    res.end();
  } catch (error) {
    clearInterval(heartbeat);
    // An accepted execution can outlive this stream. Notify its Adapter immediately,
    // keeping the transport available to deliver the JSON or SSE error.
    if (accepted) lifecycle.cancelExecution();
    if (!res.headersSent || transportSignal.aborted || res.destroyed) throw error;
    const { sessionId } = outputContext;
    const requestId =
      tracking?.answer && tracking.turn.redact ? tracking.turn.turnId : outputContext.requestId;
    await sendFrame(
      res,
      {
        id: requestId,
        event: 'chat.error',
        data: {
          session_id: sessionId,
          request_id: requestId,
          event_type: 'chat.error',
          error: 'Internal Server Error',
        },
      },
      transportSignal,
    );
    res.end();
  } finally {
    clearInterval(heartbeat);
    if (tracking && accepted && (!awaitingAnswer || transportSignal.aborted)) {
      finishTrackedTurn(tracking.store, tracking.turn);
    }
    // On ask/final the transport detaches without aborting ctx.signal. The adapter
    // owns the durable execution and distinguishes this case from a disconnected client.
    // A source may be delivered after disconnect; detach that iterator too. The
    // response can finish now, but its execution permit waits for any pending read
    // and iterator cleanup (including an async generator's finally block).
    const cleanup = opened
      .then(async (iterator) => {
        await Promise.allSettled([pendingNext, Promise.resolve().then(() => iterator.return?.())]);
      })
      .catch(() => {})
      .finally(() => streamLease?.release());
    lifecycle.keepExecution(cleanup);
  }
}

function header(
  req: IncomingMessage,
  name: string,
  pattern: RegExp,
  required: boolean,
): string | undefined {
  const value = req.headers[name];
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new ProtocolHttpError(400, 'INVALID_HEADER', 'Invalid request header');
  }
  return value;
}

function checkCredentials(req: IncomingMessage, route: Route): void {
  const authorization = req.headers.authorization;
  if (!authorization)
    throw new ProtocolHttpError(401, 'UNAUTHENTICATED', 'Authentication required');
  if (authorization.length > 4096)
    throw new ProtocolHttpError(400, 'INVALID_HEADER', 'Invalid Authorization header');
  const iam = /^(V11-HMAC-SHA256|SDK-ECDSA-P256-SHA256)\s/i.test(authorization);
  header(req, 'x-sdk-content-sha256', /^UNSIGNED-PAYLOAD$/, iam);
  header(req, 'x-sdk-date', /^\d{8}T\d{6}Z$/, iam && route === 'completions');
}

const playgroundErrorCodes: Readonly<Partial<Record<number, string>>> = {
  401: 'AgentArts.03005001',
  404: 'AgentArts.03005002',
  500: 'AgentArts.03005003',
};

function errorBody(route: Route, code: number): Record<string, unknown> {
  const message = STATUS_CODES[code] ?? 'Request failed';
  const errorCode = route === 'playground' && playgroundErrorCodes[code];
  return errorCode
    ? { error_code: errorCode, error_msg: message, code, message }
    : { code, message };
}

/** Mount the container-side routes behind a runtime gateway's PREFIX_MATCH mapping. */
export function mountManagedChatHttp(
  app: AgentArtsRuntimeApp,
  options: ManagedChatHttpOptions,
): ProtocolRegistration {
  if (typeof options?.authenticate !== 'function')
    throw new TypeError('Managed Chat requires an authenticator');
  for (const name of ['startChat', 'answerQuestion', 'interrupt', 'readHistory'] as const) {
    if (typeof options[name] !== 'function') throw new TypeError(`Managed Chat requires ${name}`);
  }
  if (options.trustedGateway !== undefined && typeof options.trustedGateway !== 'boolean')
    throw new TypeError('Managed Chat trustedGateway must be a boolean');
  const managedGateway = options.trustedGateway === true;
  const parsePlaygroundRequest = createPlaygroundRequestParser(options.playgroundLimits);
  const publicPlaygroundErrors = { ...options.playgroundErrorMessages };
  const routes: Route[] = ['completions', 'interrupt', 'history'];
  if (options.startPlayground !== undefined) {
    if (typeof options.startPlayground !== 'function')
      throw new TypeError('Managed Chat startPlayground must be a function');
    routes.push('playground');
  }
  const maxRequests = boundedInteger(options.maxRequests ?? 64, 'maxRequests');
  const heartbeatMs = boundedInteger(options.heartbeatMs ?? 10000, 'heartbeatMs', 2147483647);
  const registry: QuestionRegistry | undefined = routes.includes('playground')
    ? {
        questions: new Map(),
        aliases: new Map(),
        limit: app.maxConcurrency + maxRequests,
        timeoutMs: boundedInteger(
          options.playgroundQuestionTimeoutMs ?? 300_000,
          'Playground question timeout',
          2147483647,
        ),
      }
    : undefined;
  const registrations: ProtocolRegistration[] = [];
  try {
    for (const route of routes) {
      const path = `/v1/chat/${route}`;
      const active = new Map<ServerResponse, () => void>();
      const work = new Map<Promise<void>, () => void>();
      let closing = false;
      registrations.push(
        app.registerHttpProtocol({
          routes: [{ path, methods: [route === 'history' ? 'GET' : 'POST'] }],
          rejectionBody: (code) => errorBody(route, code),
          // Reserve room for answers when all starting turns hold execution permits.
          // History and interrupts have distinct pools so an open SSE cannot exclude them.
          maxRequests: route === 'completions' ? app.maxConcurrency + maxRequests : maxRequests,
          async handleHttp(req, res) {
            const transport = new AbortController();
            const execution = new AbortController();
            const cancelExecution = () => execution.abort();
            const stop = () => {
              transport.abort();
              cancelExecution();
              res.destroy();
            };
            if (closing) {
              stop();
              return;
            }
            active.set(res, stop);
            const keepExecution = (done: Promise<void>) => {
              const clear = () => {
                work.delete(settled);
              };
              const settled = done.then(clear, clear);
              work.set(settled, cancelExecution);
              if (closing) cancelExecution();
            };
            // A handler may dispatch an opener or register cleanup after shutdown
            // begins. Keep it in the drain until its final registrations are visible.
            let handled!: () => void;
            keepExecution(
              new Promise<void>((resolve) => {
                handled = resolve;
              }),
            );
            const finished = () => {
              req.off('aborted', disconnect);
              res.off('close', disconnect);
              res.off('error', disconnect);
              res.off('finish', finished);
              active.delete(res);
            };
            const disconnect = () => {
              if (!res.writableFinished) {
                transport.abort();
                cancelExecution();
              }
              finished();
            };
            req.once('aborted', disconnect);
            res.once('close', disconnect);
            res.once('error', disconnect);
            res.once('finish', finished);
            try {
              if (res.destroyed || req.aborted) {
                disconnect();
                return;
              }
              if (!managedGateway) {
                checkCredentials(req, route);
              }
              const request = makeProtocolRequest(req, path, transport.signal);
              const principal = await authenticateProtocol(request, options.authenticate);
              const sessionId = header(
                req,
                'x-hw-agentarts-session-id',
                /^[A-Za-z0-9_-]{1,64}$/,
                true,
              )!;
              const userId = header(
                req,
                'x-hw-agentgateway-user-id',
                /^[A-Za-z0-9_-]{1,128}$/,
                false,
              );
              const ctx = {
                principal,
                sessionId,
                userId,
                signal: execution.signal,
                requestId: randomUUID(),
              };
              await handle(
                route,
                app,
                options,
                req,
                res,
                request,
                ctx,
                heartbeatMs,
                { transportSignal: transport.signal, cancelExecution, keepExecution },
                parsePlaygroundRequest,
                registry,
              );
            } catch (error) {
              if (res.destroyed || res.writableEnded || transport.signal.aborted) return;
              if (res.headersSent) {
                res.destroy();
                return;
              }
              const status =
                error instanceof ProtocolHttpError
                  ? error.status
                  : error instanceof ConcurrencyLimitError
                    ? 503
                    : 500;
              const code =
                Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
              if (!req.complete) res.setHeader('connection', 'close');
              const body = errorBody(route, code);
              if (
                route === 'playground' &&
                error instanceof ProtocolHttpError &&
                Object.hasOwn(publicPlaygroundErrors, error.code)
              ) {
                body.error_code = error.code;
                body.error_msg = publicPlaygroundErrors[error.code];
              }
              sendJson(res, code, body);
            } finally {
              handled();
            }
          },
          async shutdown() {
            closing = true;
            if (route === 'playground' && registry) {
              for (const question of registry.questions.values())
                expireQuestion(registry, question);
            }
            for (const stop of active.values()) stop();
            for (const cancel of work.values()) cancel();
            // Settling an opener can register its detached execution and iterator cleanup.
            while (work.size) await Promise.all(work.keys());
          },
        }),
      );
    }
  } catch (error) {
    for (const registration of registrations) void registration.dispose();
    throw error;
  }
  return {
    async dispose() {
      await Promise.all(registrations.map((r) => r.dispose()));
    },
  };
}

async function handle(
  route: Route,
  app: AgentArtsRuntimeApp,
  callbacks: ManagedChatCallbacks,
  req: IncomingMessage,
  res: ServerResponse,
  request: ReturnType<typeof makeProtocolRequest>,
  ctx: ManagedChatContext,
  heartbeatMs: number,
  lifecycle: ChatLifecycle,
  parsePlaygroundRequest: ReturnType<typeof createPlaygroundRequestParser>,
  registry?: QuestionRegistry,
): Promise<void> {
  if (route === 'history') {
    const values = new URL(req.url!, 'http://localhost').searchParams.getAll('page_idx');
    if (values.length > 1) throw new ProtocolHttpError(400, 'INVALID_PAGE', 'Duplicate page_idx');
    const pageIdx = parsePageIndex(values[0]);
    const page = validateHistoryPage(
      await whileConnected(
        Promise.resolve(callbacks.readHistory({ pageIdx, pageSize: 50 }, ctx)),
        ctx.signal,
      ),
      ctx,
    );
    const data = {
      event_type: 'history.message',
      session_id: ctx.sessionId,
      request_id: ctx.requestId,
      total_pages: page.totalPages,
      page_idx: pageIdx,
    };
    for (const message of page.messages) {
      await sendFrame(
        res,
        { id: ctx.requestId, event: 'history.message', data: { ...data, message } },
        ctx.signal,
      );
    }
    await sendFrame(
      res,
      { id: ctx.requestId, event: 'history.message', data: { ...data, status: 'done' } },
      ctx.signal,
    );
    res.end();
    return;
  }
  const json = await request.json(16 * 1024 * 1024, 10000, route === 'interrupt');
  if (route === 'interrupt') {
    const body = parseInterruptRequest(json);
    const { intent } = body;
    const result = await whileConnected(
      Promise.resolve(callbacks.interrupt(body, ctx)),
      ctx.signal,
    );
    const response = validateInterruptResponse(result, intent);
    if (
      registry &&
      response.ok &&
      response.data?.result.success !== false &&
      (intent === 'cancel' || intent === 'supplement')
    ) {
      const scope = questionScope(ctx);
      for (const { turn } of registry.questions.values()) {
        if (turn.scope === scope && turn.turnId === response.request_id) {
          finishTrackedTurn(registry, turn);
          break;
        }
      }
    }
    sendJson(res, 200, response);
    return;
  }
  if (route === 'playground') {
    const body = parsePlaygroundRequest(json);
    const redact = createPlaygroundDiagnosticRedactor(body);
    const lease = app.acquireSlot();
    // The route is registered only when the adapter supplies this callback.
    await serveChat(
      res,
      ctx,
      () => callbacks.startPlayground!(body, ctx, request.headers),
      lease,
      heartbeatMs,
      lifecycle,
      registry && {
        store: registry,
        turn: { scope: questionScope(ctx), turnId: ctx.requestId, redact },
      },
    );
    return;
  }
  const body = parseChatRequest(json);
  if (typeof body.request_id === 'string') {
    let answer: PendingQuestion | undefined;
    if (registry) {
      const key = questionKey(questionScope(ctx), body.request_id);
      // Resolve either issued ID before the callback, which may settle the original execution.
      answer = registry.questions.get(key) ?? registry.aliases.get(key);
      if (!answer || expireDueQuestion(registry, answer) || !answer.answerable) {
        throw new ProtocolHttpError(404, 'QUESTION_NOT_FOUND', 'Question not found');
      }
    }
    const requestId = answer?.adapterId ?? body.request_id;
    const resumed = { ...ctx, requestId };
    await serveChat(
      res,
      resumed,
      () => callbacks.answerQuestion({ ...body, request_id: requestId }, resumed),
      undefined,
      heartbeatMs,
      lifecycle,
      registry && answer && { store: registry, turn: answer.turn, answer },
    );
  } else {
    const lease = app.acquireSlot();
    await serveChat(
      res,
      ctx,
      () => callbacks.startChat(body, ctx),
      lease,
      heartbeatMs,
      lifecycle,
      registry && {
        store: registry,
        turn: { scope: questionScope(ctx), turnId: ctx.requestId },
      },
    );
  }
}
