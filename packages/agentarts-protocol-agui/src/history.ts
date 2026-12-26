import type { Message } from '@ag-ui/core';
import { MessageSchema } from '@ag-ui/core/schemas';
import type { ExecutionPrincipal } from '@huaweicloud/agentarts-sdk/sdk/runtime';
import { ProtocolHttpError, protocolSnapshot } from '@huaweicloud/agentarts-sdk/sdk/runtime';

/** Default and maximum page sizes for the AgentArts AG-UI history extension. */
export const aguiHistoryDefaultPageSize = 50;
export const aguiHistoryMaxPageSize = 1000;
/** Same page-count ceiling as Managed Chat. */
export const aguiHistoryMaxPages = 10000;
const maxHistoryMessageBytes = 16 * 1024 * 1024;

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
 * One history page. Messages use the same AG-UI `Message` structure as
 * `MESSAGES_SNAPSHOT` and are ordered from oldest to newest.
 */
export interface AguiHistoryPage {
  readonly messages: Message[];
  /** Total pages, between 1 and 10000. An empty thread has one empty page. */
  readonly totalPages: number;
}

/**
 * A provider may return one page, or the complete ordered history for the
 * thread and let the protocol paginate it. Returning the complete history can
 * be simpler for small threads; page-oriented providers can avoid loading a
 * long log on every request.
 */
export type AguiHistoryResult = AguiHistoryPage | readonly Message[];

export type AguiHistoryProvider = (
  request: AguiHistoryRequest,
  context: AguiHistoryContext,
) => AguiHistoryResult | Promise<AguiHistoryResult>;

function invalidPage(message: string, code = 'INVALID_PAGE'): never {
  throw new ProtocolHttpError(400, code, message);
}

function pageNumber(value: string | null, name: string, maximum: number, fallback: number): number {
  if (value === null) return fallback;
  if (!/^[0-9]+$/u.test(value)) invalidPage(`Invalid ${name}`, name === 'pageSize' ? 'INVALID_PAGE_SIZE' : 'INVALID_PAGE');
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

export function paginateHistory(messages: readonly Message[], request: AguiHistoryRequest): AguiHistoryPage {
  const offset = (request.pageIdx - 1) * request.pageSize;
  return {
    messages: messages.slice(offset, offset + request.pageSize),
    totalPages: historyTotalPages(messages.length, request.pageSize),
  };
}

/**
 * Merge a full conversation or a partial update into a thread transcript.
 * For partial updates, keep omitted messages and update known ids in place.
 */
export function mergeHistoryMessages(
  previous: readonly Message[],
  next: readonly Message[],
): Message[] {
  // A full resend can start with turns that retention already dropped. Use
  // the incoming order only when it includes every retained id in order.
  let matched = 0;
  for (const message of next) {
    if (matched === previous.length) break;
    if (message.id === previous[matched].id) matched += 1;
  }
  const merged: Message[] = matched === previous.length ? [] : [...previous];
  const positions = new Map<string, number>();
  for (const [index, message] of merged.entries()) positions.set(message.id, index);
  for (const message of next) {
    const index = positions.get(message.id);
    if (index === undefined) {
      positions.set(message.id, merged.length);
      merged.push(message);
    } else {
      merged[index] = message;
    }
  }
  return merged;
}

/**
 * Keep a transcript within its retention budget by dropping the oldest
 * messages. One transcript lives in one storage record, so an unbounded
 * conversation would exceed the record size limit and stop being readable.
 * Trimming keeps the newest turns available instead of losing the endpoint.
 */
export function trimHistoryMessages(
  messages: readonly Message[],
  limits: { maxMessages: number; maxBytes: number },
): Message[] {
  let result = [...messages];
  const before = result.length;
  if (limits.maxMessages > 0 && result.length > limits.maxMessages)
    result = result.slice(result.length - limits.maxMessages);
  if (limits.maxBytes > 0) {
    while (result.length > 1 && Buffer.byteLength(JSON.stringify(result)) > limits.maxBytes)
      result = result.slice(1);
  }
  // Only a truncated transcript needs a user boundary. An untouched transcript
  // starts where the conversation started.
  if (result.length === before) return result;
  return trimToUserBoundary(result);
}

/**
 * Start a replayed transcript at a user turn. Trimming can leave the reply of
 * a dropped question at the head, and a leading tool call would render as a
 * call without its result. Leading system and developer messages are context,
 * not dialogue, so they are kept.
 */
export function trimToUserBoundary(messages: readonly Message[]): Message[] {
  const firstUser = messages.findIndex(message => message.role === 'user');
  if (firstUser <= 0) return [...messages];
  const contextOnly = messages.slice(0, firstUser).every(
    message => message.role === 'system' || message.role === 'developer',
  );
  return contextOnly ? [...messages] : messages.slice(firstUser);
}

function invalidHistory(): never {
  throw new ProtocolHttpError(500, 'INVALID_HISTORY', 'Invalid history result');
}

function checkedMessage(value: unknown): Message {
  const parsed = MessageSchema.safeParse(value);
  if (!parsed.success) invalidHistory();
  return protocolSnapshot(parsed.data as Message, maxHistoryMessageBytes);
}

/** Validate and detach provider-supplied messages before serialising them. */
export function validateHistoryMessages(value: unknown): Message[] {
  if (!Array.isArray(value)) invalidHistory();
  return value.map(checkedMessage);
}

/** Resolve both provider result forms into one validated page. */
export function resolveHistoryPage(result: unknown, request: AguiHistoryRequest): AguiHistoryPage {
  if (Array.isArray(result)) return paginateHistory(validateHistoryMessages(result), request);
  if (result === null || typeof result !== 'object') invalidHistory();
  const value = result as { messages?: unknown; totalPages?: unknown };
  const messages = validateHistoryMessages(value.messages);
  const totalPages = value.totalPages;
  if (!Number.isSafeInteger(totalPages) || (totalPages as number) < 1 || (totalPages as number) > aguiHistoryMaxPages)
    invalidHistory();
  if (messages.length > request.pageSize) invalidHistory();
  return { messages, totalPages: totalPages as number };
}
