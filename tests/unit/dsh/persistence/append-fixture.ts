import { Context } from '@deepseek-ai/cordis';
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';

import {
  SessionJournal,
  type MemoryStore,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';
import {
  dshCodec,
  type DshEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';
import { SessionStoreError } from '../../../../packages/dsh-agentarts-memory/src/shared/session-store-error.js';

/** Shared fixtures of the append-queue and append-extraction suites. */
export const id = 'queue-session';
export const other = 'queue-session-other';
export const LIMIT = 2 * 1024 * 1024;
export const KEY = '00000000-0000-4000-8000-000000000000';
export const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1000, isSeeded: false };

export const unavailable = (): SessionStoreError =>
  new SessionStoreError('unavailable', 'HTTP 503', { status: 503 });
export const conflict = (): SessionStoreError =>
  new SessionStoreError('conflict', 'position conflict', {
    code: 'SESSION_MESSAGE_POSITION_CONFLICT',
  });

export type Payload = DshEvent['payload'];

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

// The outcome of a promise, once it has settled.
export function outcome(promise: Promise<unknown>): { settled: boolean; status?: string } {
  const state = { settled: false, status: undefined as string | undefined };
  promise.then(
    () => {
      state.settled = true;
      state.status = 'resolved';
    },
    () => {
      state.settled = true;
      state.status = 'rejected';
    },
  );
  return state;
}

export const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export const openQueue = (
  store: MemoryStore,
  sessionId = id,
  options: Record<string, unknown> = { appendDebounceMs: 0 },
) => new SessionJournal(store, dshCodec, options).open(sessionId);

export interface StoreLine {
  rows: Array<Record<string, unknown>>;
  calls: Array<{
    prev_seq: number;
    tail: number;
    key?: string;
    messages: Array<Record<string, unknown>>;
    bytes: number;
    overlap: boolean;
  }>;
  hooks: Array<
    | ((
        body: { prev_seq: number; messages: Array<Record<string, unknown>> },
        rows: Array<Record<string, unknown>>,
      ) => Promise<void>)
    | undefined
  >;
  readHooks: Array<() => Promise<void>>;
  active: number;
  before?: (
    body: { prev_seq: number; messages: Array<Record<string, unknown>> },
    rows: Array<Record<string, unknown>>,
  ) => Promise<void>;
}

// A fake Messages data plane with one line per Session: stored message rows,
// one scripted hook per write and per range read, and a record of every write
// with its body size.
export function memoryStore({ header: stored }: { header?: Record<string, unknown> } = {}): MemoryStore & {
  line(sessionId: string): StoreLine;
  listMessages: MemoryStore['listMessages'];
} {
  const lines = new Map<string, StoreLine>();
  const line = (sessionId: string): StoreLine => {
    if (!lines.has(sessionId)) {
      lines.set(sessionId, { rows: [], calls: [], hooks: [], readHooks: [], active: 0 });
    }
    return lines.get(sessionId)!;
  };
  // Sessions remember the identity their creation carried, so provider-mode
  // ownership checks can read it back through getSession.
  const created = new Map<string, Record<string, unknown>>();
  const store = {
    line,
    async createSession(body: Record<string, unknown>) {
      created.set(String(body.id), body);
      return body;
    },
    async getSession(sessionId: string) {
      const known = created.get(sessionId);
      return {
        id: sessionId,
        ...(known?.actor_id !== undefined ? { actor_id: known.actor_id } : {}),
        ...(known?.assistant_id !== undefined ? { assistant_id: known.assistant_id } : {}),
        meta: {
          harness: {
            format: 'dsh/v1',
            storage: 'messages/v1',
            header: { createdAt: 1000, ...stored, id: sessionId },
            initial_event_count: 0,
          },
        },
      };
    },
    async listMessages(
      sessionId: string,
      { offset = 0, limit = 100 }: { offset?: number; limit?: number } = {},
    ) {
      await line(sessionId).readHooks.shift()?.();
      const { rows } = line(sessionId);
      return { total: rows.length, offset, items: rows.slice(offset, offset + limit) };
    },
    async appendMessages(
      sessionId: string,
      body: {
        prev_seq: number;
        idempotency_key?: string;
        messages: Array<Record<string, unknown>>;
      },
    ) {
      const current = line(sessionId);
      current.calls.push({
        prev_seq: body.prev_seq,
        tail: current.rows.length,
        key: body.idempotency_key,
        messages: body.messages,
        bytes: Buffer.byteLength(JSON.stringify(body)),
        overlap: current.active > 0,
      });
      current.active++;
      try {
        await current.hooks.shift()?.(body, current.rows);
        await current.before?.(body, current.rows);
        // Like the data plane, refuse a batch that does not continue the tail.
        if (body.prev_seq !== current.rows.length) throw conflict();
        const appended = body.messages.map((message, at) => ({
          ...message,
          seq: body.prev_seq + at + 1,
        }));
        current.rows.push(...appended);
        return { count: appended.length, messages: appended };
      } finally {
        current.active--;
      }
    },
    async deleteSession() {},
    async listSessions() {
      return { items: [] };
    },
    async getMessage() {
      return undefined;
    },
  };
  return store as unknown as MemoryStore & {
    line(sessionId: string): StoreLine;
    listMessages: MemoryStore['listMessages'];
  };
}

/** The mounted surface the tests drive: loose on purpose, the listeners are untyped. */
export interface TestContext {
  emit(event: string, ...args: unknown[]): void;
  parallel(event: string, ...args: unknown[]): Promise<unknown[]>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sessionPersistence: any;
}

export async function mount(
  t: { onTestFinished(fn: () => unknown): void },
  store: MemoryStore,
  options: Record<string, unknown> = {},
): Promise<TestContext> {
  const ctx = new Context();
  t.onTestFinished(() => ctx.fiber.dispose());
  await ctx.plugin(
    DshSessionPersistence,
    new SessionJournal(store, dshCodec, { appendDebounceMs: 0, ...options }),
  );
  return ctx as unknown as TestContext;
}

// Message fixtures for the extraction toggle. `userText` is a codec-level
// payload; the `live*` events are full envelopes that `validateStoredEvents`
// accepts, so a mounted handle can carry them too.
export const userText = (
  seq: number,
  text = '你好',
  source: Record<string, unknown> = { kind: 'user' },
): Payload =>
  ({
    type: 'user/message',
    seq,
    time: 1000 + seq,
    surfaceOp: 'append',
    data: { source, content: [{ type: 'text', text }] },
  }) as Payload;
export const liveUser = (
  seq: number,
  text = '你好',
  source: Record<string, unknown> = { kind: 'user' },
): Payload =>
  ({
    type: 'user/message',
    seq,
    time: 1000 + seq,
    surfaceOp: 'append',
    data: { id: 'm' + seq, role: 'user', source, content: [{ type: 'text', text }] },
  }) as Payload;
export const liveAssistant = (seq: number, text = '回答'): Payload =>
  ({
    type: 'assistant/message',
    seq,
    time: 1000 + seq,
    surfaceOp: 'append',
    data: {
      message: {
        id: 'a' + seq,
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'text', text }],
      },
    },
  }) as Payload;
export const liveToolCall = (
  seq: number,
  callId = 'c' + seq,
  name = 'run',
  args = '{}',
): Payload =>
  ({
    type: 'tool/call',
    seq,
    time: 1000 + seq,
    data: { callId, name, arguments: args },
  }) as Payload;
export const liveToolResult = (seq: number, callId = 'c' + (seq - 1), text = 'done'): Payload =>
  ({
    type: 'tool/result',
    seq,
    time: 1000 + seq,
    surfaceOp: 'append',
    data: {
      message: {
        id: 'r' + seq,
        role: 'tool',
        source: { kind: 'tool', callId },
        content: [{ type: 'text', text }],
        toolCallId: callId,
      },
    },
  }) as Payload;
export const asRecord = (payload: Payload): DshEvent =>
  ({
    id: 'dsh:' + payload.seq,
    type: payload.type,
    timestamp: new Date(payload.time).toISOString(),
    payload,
  }) as DshEvent;
export const rowFlags = (line: StoreLine): boolean[] =>
  line.rows.map((row) => row.skip_extract as boolean);
export const rowIds = (line: StoreLine): Array<string | undefined> =>
  line.rows.map((row) => row.id as string | undefined);
export const lengths = (line: StoreLine): number[] =>
  line.calls.map((call) => call.messages.length);
export const sent = (line: StoreLine): Array<[number, number]> =>
  line.calls.map((call) => [call.prev_seq, call.messages.length] as [number, number]);
export const reason = (error: unknown): unknown =>
  error instanceof AggregateError ? error.errors[0] : error;

// A live toggle the tests can flip between event reception and the send.
export function liveToggle(): {
  options: { extractEnabled: () => boolean; appendDebounceMs: number };
  set(enabled: boolean): void;
} {
  let enabled = true;
  return {
    options: { extractEnabled: () => enabled, appendDebounceMs: 0 },
    set: (value: boolean) => {
      enabled = value;
    },
  };
}

// A live whitelist the tests can narrow between event reception and the send.
export function liveTypes(): {
  options: { extractEnabled: true; extractTypes: () => string[] | undefined; appendDebounceMs: 0 };
  set(types: string[]): void;
} {
  let types = ['user/message', 'assistant/message', 'tool/call', 'tool/result'] as string[];
  return {
    options: {
      extractEnabled: true as const,
      extractTypes: () => types,
      appendDebounceMs: 0 as const,
    },
    set: (value: string[]) => {
      types = value;
    },
  };
}
