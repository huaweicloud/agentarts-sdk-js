import type { ExecutionPrincipal, ProtocolRequest } from '@huaweicloud/agentarts-sdk/sdk/runtime';
import type {
  ManagedAgentChatEvent,
  ManagedAgentHistoryMessage,
  ManagedAgentInterruptIntent,
  ManagedAgentInterruptResponse,
  ManagedAgentPlaygroundRequest,
  ManagedAgentResumeChatRequest,
  ManagedAgentStartChatRequest,
} from '@huaweicloud/agentarts-sdk/sdk/service';

export interface ManagedChatContext {
  readonly sessionId: string;
  /** Optional gateway user hint. The authenticated caller is principal. */
  readonly userId?: string;
  readonly principal: ExecutionPrincipal;
  /** Original turn ID at start; the submitted pause ID on entry to answerQuestion. */
  readonly requestId: string;
  readonly signal: AbortSignal;
}

export interface ManagedChatHistoryPage {
  /** This page's records in newest-first order. */
  messages: readonly ManagedAgentHistoryMessage[];
  /** Total page count (1–10000). An empty history has one empty page. */
  totalPages: number;
}

/** Server callbacks emit protocol events. The initial gateway acknowledgement is a client-side wire event. */
export type ManagedChatWireEvent = Exclude<ManagedAgentChatEvent, { event: 'web.response' }>;

/** The transport fills in a required payload discriminator from the SSE event name. */
type CallbackEvent<E extends ManagedChatWireEvent> = E extends ManagedChatWireEvent
  ? Omit<E, 'data'> & {
      data: Omit<E['data'], 'event_type'> & { event_type?: E['data']['event_type'] };
    }
  : never;
export type ManagedChatCallbackEvent = CallbackEvent<ManagedChatWireEvent>;

type ChatStream = AsyncIterable<ManagedChatCallbackEvent>;
type Awaitable<T> = T | Promise<T>;

/** Use this form if execution continues after the current response stream ends (e.g. while awaiting an answer). */
export interface ManagedChatExecution {
  events: ChatStream;
  /** Settles only after execution and its resource cleanup have both finished. */
  executionDone: Promise<void>;
}

/** The Adapter resolves the submitted pause ID to its original turn before returning this stream. */
export interface ManagedChatResumedStream {
  readonly turnId: string;
  events: ChatStream;
  /** Optional completion notification for Adapter work performed by this response. */
  executionDone?: Promise<void>;
}

export interface ManagedChatCallbacks {
  startChat(
    body: ManagedAgentStartChatRequest,
    ctx: ManagedChatContext,
  ): Awaitable<ChatStream | ManagedChatExecution>;
  /** Mounts POST /v1/chat/playground. Configuration applies only to this debug turn. */
  startPlayground?(
    body: ManagedAgentPlaygroundRequest,
    ctx: ManagedChatContext,
    /** Container-side request headers, for verifying gateway authorization. */
    headers?: ProtocolRequest['headers'],
  ): Awaitable<ChatStream | ManagedChatExecution>;
  answerQuestion(
    body: ManagedAgentResumeChatRequest,
    ctx: ManagedChatContext,
  ): Awaitable<ChatStream | ManagedChatExecution | ManagedChatResumedStream>;
  interrupt(
    body: { intent: ManagedAgentInterruptIntent },
    ctx: ManagedChatContext,
  ): Awaitable<ManagedAgentInterruptResponse>;
  readHistory(
    page: { pageIdx: number; pageSize: 50 },
    ctx: ManagedChatContext,
  ): Awaitable<ManagedChatHistoryPage>;
}
