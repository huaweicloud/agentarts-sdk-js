import { createElement, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  RECALL_PROGRESS_PATH,
  RECALL_PROGRESS_QUERY_MAX_CHARS,
  RECALL_PROGRESS_SESSION_PARAM,
  RECALL_PROGRESS_TURN_PARAM,
} from '../shared/recall-progress.js';
import type { PresentedMemory } from '../shared/memory-presentation.js';
import { MemoryReferences, RecallStatus } from './MemoryPresentation.js';
import {
  MEMORY_SEARCH_PROGRESS_KIND,
  memorySearchProgressDefinition,
} from './memory-search-progress.js';
import { MEMORY_REFERENCE_KIND, memoryTurnDefinition, mergeTurnMemories } from './memory-turn.js';
import css from './MemoryViews.module.css';

const RECALL_PROGRESS_KIND = 'agentarts-memory-recall-progress';
const FOOTER_ID = 'agentarts-memory-references';
const RECALL_DISMISS_MS = 180;

interface Source<Value> {
  getSnapshot(): Value;
  subscribe(listener: () => void): () => void;
}

interface SlotRegistration {
  name: string;
  key?: string;
  id?: string;
  locale?: string;
  inject?: () => unknown;
}

export interface MemoryViewContext {
  slots: {
    inject(name: string, register: () => unknown): unknown;
    register<Props>(options: SlotRegistration, view: (props: Props) => unknown): unknown;
  };
  locale: Partial<Source<{ active: string }>>;
  sessions?: { binding?(sessionId: string): unknown };
  uiConversation?: {
    events: { register(definition: unknown): () => void };
    binding(binding: unknown): {
      target(name: 'chat'): {
        getSnapshot():
          | {
              nodes: {
                turnDataSource(
                  turn: number,
                  kind: string,
                ): Source<readonly (readonly PresentedMemory[])[]>;
              };
            }
          | undefined;
      };
    };
  };
  effect(install: () => () => void): unknown;
}

interface ProgressEvent {
  seq: number;
  data: { turn?: number; step?: number; chunk?: { type: string } };
}

interface TurnStartMatch {
  event: ProgressEvent;
  location: unknown;
}

const startRecall = (event: ProgressEvent) =>
  typeof event.data.turn === 'number' ? { id: String(event.data.turn), role: 'start' } : null;

const stopRecall = (event: ProgressEvent) =>
  typeof event.data.turn === 'number' ? { id: String(event.data.turn), role: 'update' } : null;

const stopFirstStepRecall = (event: ProgressEvent) =>
  event.data.step === 1 ? stopRecall(event) : null;

const recallProgressDefinition = {
  kind: RECALL_PROGRESS_KIND,
  target: 'chat',
  match: {
    'turn/start': startRecall,
    'turn/end': stopRecall,
    // The first step may start before the browser receives the recall frame.
    // Keep the seat through that handoff, then close at the first output block.
    'assistant/live-chunk': (event: ProgressEvent) =>
      event.data.chunk?.type === 'block-start' ? stopFirstStepRecall(event) : null,
    'assistant/message': stopFirstStepRecall,
    'tool/call': stopFirstStepRecall,
    'step/end': stopFirstStepRecall,
  },
  start: () => true,
  update: () => false,
  buildViewNode(context: { key: string; id: string; state?: boolean; start?: TurnStartMatch }) {
    if (!context.start) return null;
    const { event, location } = context.start;
    return {
      key: context.key,
      id: context.id,
      kind: RECALL_PROGRESS_KIND,
      target: 'chat',
      anchorSeq: event.seq,
      location,
      groupTree: 'turn',
      visibility: context.state ? 'visible' : 'hidden',
      data: { turn: event.data.turn },
    };
  },
};

const noSubscribe = () => () => {};
const emptySource = { subscribe: noSubscribe, getSnapshot: () => undefined };

interface ProgressViewProps {
  node: { data: { turn: number } };
  sessionId: string;
}

/** Follow Host-owned activity without storing progress or asking the memory service again. */
async function followRecall(
  sessionId: string,
  turn: number,
  signal: AbortSignal,
  publish: (queries: readonly string[]) => void,
): Promise<void> {
  const page = globalThis as typeof globalThis & {
    __DSH_TRANSPORT__?: { fetch?: typeof fetch };
  };
  const url = new URL(RECALL_PROGRESS_PATH.slice(1), document.baseURI);
  url.searchParams.set(RECALL_PROGRESS_SESSION_PARAM, sessionId);
  url.searchParams.set(RECALL_PROGRESS_TURN_PARAM, String(turn));
  const send = page.__DSH_TRANSPORT__?.fetch ?? ((input, init) => fetch(input, init));
  const response = await send(url.href, {
    method: 'GET',
    redirect: 'error',
    mode: 'same-origin',
    signal,
  });
  if (!response.ok || !response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const next = await reader.read();
      if (next.done || signal.aborted) break;
      buffer += decoder.decode(next.value, { stream: true });
      if (buffer.length > 8192) return;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const frame: unknown = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (
          !Array.isArray(frame) ||
          frame.length > 8 ||
          frame.some(
            (query) => typeof query !== 'string' || query.length > RECALL_PROGRESS_QUERY_MAX_CHARS,
          )
        )
          return;
        publish(frame);
        newline = buffer.indexOf('\n');
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function registerMemoryViews(ctx: MemoryViewContext, autoRecall: Source<boolean>): void {
  const service = ctx.uiConversation;
  if (!service) return;

  const subscribeLocale = ctx.locale.subscribe?.bind(ctx.locale) ?? noSubscribe;
  const localeSnapshot = () => ctx.locale.getSnapshot?.().active ?? 'en';
  const useLocale = () => useSyncExternalStore(subscribeLocale, localeSnapshot);

  const SearchProgress = ({ node }: { node: { data: { queries: readonly string[] } } }) => {
    const locale = useLocale();
    return createElement(RecallStatus, { queries: node.data.queries, locale });
  };

  const ActiveRecall = ({ node, sessionId }: ProgressViewProps) => {
    const locale = useLocale();
    const [queries, setQueries] = useState<readonly string[] | null>(null);
    const { turn } = node.data;
    useEffect(() => {
      const lifetime = new AbortController();
      let received = false;
      let dismiss: ReturnType<typeof setTimeout> | undefined;
      void followRecall(sessionId, turn, lifetime.signal, (frame) => {
        received = true;
        setQueries(frame);
      })
        .catch(() => {})
        .finally(() => {
          // An immediate EOF can otherwise erase the first frame before paint.
          if (received && !lifetime.signal.aborted) {
            dismiss = setTimeout(() => setQueries(null), RECALL_DISMISS_MS);
          }
        });
      return () => {
        clearTimeout(dismiss);
        lifetime.abort();
      };
    }, [sessionId, turn]);
    return queries === null
      ? null
      : createElement(
          'div',
          { className: css.recallInFlow },
          createElement(RecallStatus, { queries, locale }),
        );
  };

  const AutoRecall = (props: ProgressViewProps) => {
    const enabled = useSyncExternalStore(autoRecall.subscribe, autoRecall.getSnapshot);
    return enabled
      ? createElement(ActiveRecall, { ...props, key: `${props.sessionId}:${props.node.data.turn}` })
      : null;
  };

  const TurnReferences = ({ turn, sessionId }: { turn: { turn: number }; sessionId: string }) => {
    const locale = useLocale();
    const binding = ctx.sessions?.binding?.(sessionId);
    const snapshot =
      binding === undefined ? undefined : service.binding(binding).target('chat').getSnapshot();
    const source = snapshot?.nodes.turnDataSource(turn.turn, MEMORY_REFERENCE_KIND) ?? emptySource;
    const groups = useSyncExternalStore(source.subscribe, source.getSnapshot);
    const memories = useMemo(() => mergeTurnMemories(groups ?? []), [groups]);
    if (!memories.length) return null;
    return createElement(
      'div',
      { className: css.referenceInFlow },
      createElement(MemoryReferences, { memories, locale }),
    );
  };

  // Keep the host's generic rows on compositions that do not expose the footer.
  ctx.slots.inject('conversation.chat.turnTail', function* () {
    yield ctx.slots.register(
      {
        name: 'conversation.chat.turnTail',
        id: FOOTER_ID,
      },
      TurnReferences,
    );
    yield service.events.register(memoryTurnDefinition);
  });
  ctx.slots.inject('conversation.chat.node', function* () {
    yield ctx.slots.register(
      {
        name: 'conversation.chat.node',
        key: RECALL_PROGRESS_KIND,
      },
      AutoRecall,
    );
    yield service.events.register(recallProgressDefinition);
    yield ctx.slots.register(
      { name: 'conversation.chat.node', key: MEMORY_SEARCH_PROGRESS_KIND },
      SearchProgress,
    );
    yield service.events.register(memorySearchProgressDefinition);
  });
}
