import { randomUUID } from 'node:crypto';
import { encodeRfc3986 } from '../utils/query.js';
import { responseMediaType, type RequestResult } from './http-client.js';
import { consumeSse, readFrames } from './managed-agent-stream.js';
import type {
  A2aAgentCard,
  A2aOptions,
  A2aRequest,
  A2aResults,
  A2aSendResult,
  A2aStreamEvent,
  A2aTask,
  A2aTaskList,
  AguiEvent,
} from './runtime-protocol-types.js';

export class RuntimeProtocolError extends Error {
  override name = 'RuntimeProtocolError';
  constructor(
    message: string,
    readonly code?: number | string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export class RuntimeStreamError extends Error {
  override name = 'RuntimeStreamError';
}

export interface ProtocolRequest {
  method: 'GET' | 'POST';
  path: string;
  params?: Record<string, unknown>;
  body?: unknown;
  stream?: boolean;
  rest?: boolean;
  rpcId?: A2aRequest['id'];
  expectedTaskId?: string;
}

function segment(value: string): string {
  if (typeof value !== 'string' || !value || value === '.' || value === '..') {
    throw new TypeError('Invalid A2A path segment');
  }
  return encodeRfc3986(value);
}

const streamingOperations = {
  SendMessage: false,
  SendStreamingMessage: true,
  GetTask: false,
  ListTasks: false,
  CancelTask: false,
  SubscribeToTask: true,
} satisfies Record<A2aRequest['method'], boolean>;

export function a2aRequest(
  request: A2aRequest,
  binding: A2aOptions['binding'] = 'JSONRPC',
): ProtocolRequest {
  const { method, params } = request;
  if (
    !Object.hasOwn(streamingOperations, method) ||
    !object(params) ||
    (request.jsonrpc !== undefined && request.jsonrpc !== '2.0')
  ) {
    throw new TypeError('Invalid A2A request');
  }
  // An RPC id correlates envelopes, not the task inside a result or stream.
  // V11 signing can yield before serialization. Snapshot the target for both bindings.
  let wireParams: Record<string, unknown> = params;
  let expectedTaskId: string | undefined;
  if (method === 'SendMessage' || method === 'SendStreamingMessage') {
    if (!object(params.message)) throw new TypeError('Expected an A2A message');
    const message = { ...params.message };
    if (message.taskId !== undefined && typeof message.taskId !== 'string') {
      throw new TypeError('Expected an A2A task ID');
    }
    // An omitted or empty taskId lets the server assign a new task.
    expectedTaskId = message.taskId || undefined;
    wireParams = { ...params, message };
  } else if (method === 'GetTask' || method === 'CancelTask' || method === 'SubscribeToTask') {
    if (typeof params.id !== 'string' || !params.id) throw new TypeError('Expected an A2A task ID');
    expectedTaskId = params.id;
    wireParams = { ...params, id: expectedTaskId };
  }
  const stream = streamingOperations[method];
  if (binding === 'JSONRPC') {
    const id = request.id === undefined ? randomUUID() : request.id;
    return {
      method: 'POST',
      path: '/a2a',
      stream,
      rpcId: id,
      expectedTaskId,
      body: { jsonrpc: '2.0', method, params: wireParams, id },
    };
  }
  if (binding !== 'HTTP+JSON') throw new TypeError('Unsupported A2A binding');
  const base = '/a2a/rest' + (params.tenant ? '/' + segment(params.tenant) : '');
  const common = { rest: true, stream, expectedTaskId };
  switch (request.method) {
    case 'SendMessage':
    case 'SendStreamingMessage':
      return {
        ...common,
        method: 'POST',
        path: base + (stream ? '/message:stream' : '/message:send'),
        body: wireParams,
      };
    case 'GetTask':
      return {
        ...common,
        method: 'GET',
        path: base + '/tasks/' + segment(request.params.id),
        params: { historyLength: request.params.historyLength },
      };
    case 'ListTasks': {
      const { tenant, ...filters } = request.params;
      return { ...common, method: 'GET', path: base + '/tasks', params: filters };
    }
    case 'CancelTask':
    case 'SubscribeToTask':
      return {
        ...common,
        method: 'POST',
        path: base + '/tasks/' + segment(request.params.id) + (stream ? ':subscribe' : ':cancel'),
        body:
          request.method === 'CancelTask' && request.params.metadata
            ? { metadata: request.params.metadata }
            : undefined,
      };
    default:
      throw new TypeError('Unsupported A2A operation');
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unwrapA2a(value: unknown, id?: A2aRequest['id']): Record<string, unknown> {
  if (!object(value)) throw new RuntimeProtocolError('Expected a JSON object');
  if (object(value.error)) {
    const { message, code, data } = value.error;
    throw new RuntimeProtocolError(
      typeof message === 'string' ? message : 'Protocol error',
      typeof code === 'number' || typeof code === 'string' ? code : undefined,
      id === undefined ? (value.error.details ?? data) : data,
    );
  }
  if (id === undefined) return value;
  if (value.jsonrpc !== '2.0' || value.id !== id || !object(value.result)) {
    throw new RuntimeProtocolError('Invalid or mismatched A2A JSON-RPC response');
  }
  return value.result;
}

export function agentCard(result: RequestResult): A2aAgentCard {
  if (!result.streaming) {
    const card = unwrapA2a(result.data);
    if (
      typeof card.name === 'string' &&
      typeof card.version === 'string' &&
      typeof card.description === 'string' &&
      Array.isArray(card.supportedInterfaces) &&
      card.supportedInterfaces.every(
        (item) =>
          object(item) &&
          typeof item.url === 'string' &&
          typeof item.protocolBinding === 'string' &&
          typeof item.protocolVersion === 'string',
      )
    ) {
      return card as A2aAgentCard;
    }
  }
  result.close();
  throw new RuntimeProtocolError('Invalid A2A Agent Card');
}

function isPart(value: unknown): boolean {
  if (!object(value)) return false;
  // A2A content is a oneof. The data arm can hold any JSON value, including null.
  const arms = ['text', 'raw', 'url', 'data'].filter((key) => Object.hasOwn(value, key));
  if (arms.length !== 1) return false;
  const arm = arms[0]!;
  return (
    (arm === 'data' || typeof value[arm] === 'string') &&
    (value.mediaType === undefined || typeof value.mediaType === 'string') &&
    (value.filename === undefined || typeof value.filename === 'string') &&
    (value.metadata === undefined || object(value.metadata))
  );
}

function hasParts(value: Record<string, unknown>): boolean {
  return Array.isArray(value.parts) && value.parts.length > 0 && value.parts.every(isPart);
}

function isMessage(value: unknown): boolean {
  return (
    object(value) &&
    typeof value.messageId === 'string' &&
    (value.role === 'ROLE_AGENT' || value.role === 'ROLE_USER') &&
    (value.taskId === undefined || typeof value.taskId === 'string') &&
    (value.contextId === undefined || typeof value.contextId === 'string') &&
    hasParts(value)
  );
}

function isArtifact(value: unknown): boolean {
  return object(value) && typeof value.artifactId === 'string' && hasParts(value);
}

function isStatus(value: unknown): boolean {
  return (
    object(value) &&
    typeof value.state === 'string' &&
    (value.message === undefined || isMessage(value.message))
  );
}

function isTask(value: unknown): value is A2aTask {
  return (
    object(value) &&
    typeof value.id === 'string' &&
    typeof value.contextId === 'string' &&
    isStatus(value.status) &&
    (value.artifacts === undefined ||
      (Array.isArray(value.artifacts) && value.artifacts.every(isArtifact))) &&
    (value.history === undefined ||
      (Array.isArray(value.history) && value.history.every(isMessage)))
  );
}

function isSendResult(value: Record<string, unknown>): value is A2aSendResult {
  if ('task' in value) return !('message' in value) && isTask(value.task);
  return isMessage(value.message);
}

function decodeSendResult(value: Record<string, unknown>, expectedTaskId?: string): A2aSendResult {
  if (!isSendResult(value)) throw new RuntimeProtocolError('Invalid A2A send result');
  checkTaskId(expectedTaskId, value.task ? value.task.id : value.message.taskId);
  return value;
}

function isTaskList(value: unknown): value is A2aTaskList {
  if (!object(value)) return false;
  // Protobuf JSON may omit default values, including an empty repeated field.
  const { tasks, nextPageToken, pageSize, totalSize } = value;
  const count = (n: unknown) =>
    n === undefined || (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0);
  return (
    (Object.keys(value).length === 0 ||
      [tasks, nextPageToken, pageSize, totalSize].some((v) => v !== undefined)) &&
    (tasks === undefined || (Array.isArray(tasks) && tasks.every(isTask))) &&
    (nextPageToken === undefined || typeof nextPageToken === 'string') &&
    count(pageSize) &&
    count(totalSize)
  );
}

function checkTaskId(expected: string | undefined, actual: string | undefined): void {
  if (expected !== undefined && actual !== expected) {
    throw new RuntimeProtocolError('A2A response belongs to a different task');
  }
}

function decodeUpdate(value: Record<string, unknown>, expectedTaskId?: string): A2aStreamEvent {
  const fields = ['task', 'message', 'statusUpdate', 'artifactUpdate'];
  if (fields.filter((key) => key in value).length !== 1) {
    throw new RuntimeProtocolError('Expected one A2A stream payload');
  }
  if ('task' in value || 'message' in value) return decodeSendResult(value, expectedTaskId);
  const update = value.statusUpdate ?? value.artifactUpdate;
  if (object(update) && typeof update.taskId === 'string' && typeof update.contextId === 'string') {
    checkTaskId(expectedTaskId, update.taskId);
    if (value.statusUpdate === update && isStatus(update.status)) return value as A2aStreamEvent;
    if (
      value.artifactUpdate === update &&
      isArtifact(update.artifact) &&
      (update.append === undefined || typeof update.append === 'boolean') &&
      (update.lastChunk === undefined || typeof update.lastChunk === 'boolean')
    ) {
      return value as A2aStreamEvent;
    }
  }
  throw new RuntimeProtocolError('Invalid A2A stream event');
}

function complete(event: A2aStreamEvent): boolean {
  if ('message' in event) return true;
  if ('artifactUpdate' in event) return false;
  const { state } = 'task' in event ? event.task.status : event.statusUpdate.status;
  return [
    'TASK_STATE_COMPLETED',
    'TASK_STATE_CANCELED',
    'TASK_STATE_FAILED',
    'TASK_STATE_REJECTED',
    'TASK_STATE_INPUT_REQUIRED',
    'TASK_STATE_AUTH_REQUIRED',
  ].includes(state);
}

export function a2aResponse(
  method: A2aRequest['method'],
  request: ProtocolRequest,
  result: RequestResult,
): A2aResults[A2aRequest['method']] {
  if (request.stream) {
    // A2A can reject a streaming operation with a JSON error before switching to SSE.
    if (!result.streaming) unwrapA2a(result.data, request.rpcId);
    return protocolStream(
      result,
      (value) => decodeUpdate(unwrapA2a(value, request.rpcId), request.expectedTaskId),
      complete,
    );
  }
  if (result.streaming) {
    result.close();
    throw new RuntimeProtocolError('Expected A2A JSON response');
  }
  const value = unwrapA2a(result.data, request.rpcId);
  switch (method) {
    case 'SendMessage':
      return decodeSendResult(value, request.expectedTaskId);
    case 'GetTask':
    case 'CancelTask':
      if (isTask(value)) {
        checkTaskId(request.expectedTaskId, value.id);
        return value;
      }
      break;
    case 'ListTasks':
      if (isTaskList(value)) return value;
  }
  throw new RuntimeProtocolError('Invalid A2A response for ' + method);
}

export function aguiStream(
  result: RequestResult,
  schema: typeof import('@ag-ui/core/schemas').EventSchema,
  threadId: string,
  runId: string,
) {
  return protocolStream<AguiEvent>(
    result,
    (value) => {
      const event = schema.safeParse(value);
      if (!event.success) throw new RuntimeProtocolError('Invalid AG-UI event');
      const { data } = event;
      if (
        (data.type === 'RUN_STARTED' || data.type === 'RUN_FINISHED') &&
        (data.threadId !== threadId || data.runId !== runId)
      ) {
        throw new RuntimeProtocolError('AG-UI event belongs to a different thread or run');
      }
      return data;
    },
    (event) => event.type === 'RUN_FINISHED' || event.type === 'RUN_ERROR',
  );
}

function protocolStream<T>(
  result: RequestResult,
  decode: (value: unknown) => T,
  terminal: (event: T) => boolean,
): AsyncGenerator<T> {
  if (
    !result.streaming ||
    responseMediaType(result.headers['content-type']) !== 'text/event-stream'
  ) {
    result.close();
    throw new RuntimeProtocolError('Expected text/event-stream');
  }
  return consumeSse(result, async function* (signal) {
    let last: T | undefined;
    try {
      for await (const frame of readFrames(result, signal)) {
        const event = decode(frame.data);
        if (terminal(event)) {
          last = event;
          break;
        }
        yield event;
      }
    } catch (error) {
      if (signal.aborted || error instanceof RuntimeProtocolError) throw error;
      if (error instanceof SyntaxError) throw new RuntimeProtocolError('Invalid JSON in SSE data');
      throw new RuntimeStreamError('Runtime stream interrupted', { cause: error });
    }
    if (signal.aborted) return;
    if (last === undefined)
      throw new RuntimeStreamError('Runtime stream ended before a terminal event');
    // Leaving the loop releases the reader lock. Close before yielding the final
    // event, even if the consumer never asks for another one.
    result.close();
    yield last;
  });
}
