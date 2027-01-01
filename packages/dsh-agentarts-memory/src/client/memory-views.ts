import { createElement, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  RECALL_PROGRESS_PATH,
  RECALL_PROGRESS_QUERY_MAX_CHARS,
  RECALL_PROGRESS_SESSION_PARAM,
  RECALL_PROGRESS_TURN_PARAM,
} from '../shared/recall-progress.js';
import type { PresentedMemory } from '../shared/memory-presentation.js';
import { fetchHostRoute } from './host-route.js';
import { MemoryReferences, RecallStatus } from './MemoryPresentation.js';
import {
  MEMORY_SEARCH_PROGRESS_KIND,
  memorySearchProgressDefinition,
  type MemorySearchProgressData,
} from './memory-search-progress.js';
import {
  HIDDEN_RECALL_DISPLAY,
  RECALL_MIN_VISIBLE_MS,
  advanceRecallDisplay,
  hideRecallDisplay,
  mergeRecallQueries,
  type RecallDisplayState,
} from './recall-display.js';
import { MEMORY_REFERENCE_KIND, memoryTurnDefinition, mergeTurnMemories } from './memory-turn.js';
import css from './MemoryViews.module.css';

const RECALL_PROGRESS_KIND = 'agentarts-memory-recall-progress';
const FOOTER_ID = 'agentarts-memory-references';

interface Source<Value> {
  getSnapshot(): Value;
  subscribe(listener: () => void): () => void;
}

interface SlotRegistration {
  name: string;
  key?: string;
  id?: string;
  order?: number;
  locale?: string;
  inject?: (sessionId: string) => unknown;
}

interface ChatTurnTailDataLike {
  readonly turn?: number;
  readonly closing?: {
    readonly finalNode?: { readonly messageId?: string };
  } | null;
}

interface ChatNodeLike {
  readonly kind?: string;
  readonly data?: ChatTurnTailDataLike;
}

interface ChatSnapshotLike {
  readonly nodes: {
    turnDataSource<Value = unknown>(
      turn: number,
      kind: string,
    ): Source<readonly Value[]>;
    values?(): readonly ChatNodeLike[];
  };
}

type UseChat = <Value>(
  select: (snapshot: ChatSnapshotLike) => Value,
  equal?: (left: Value, right: Value) => boolean,
) => Value;

interface ReferencesActionProps {
  readonly messageId: string;
  readonly useChat: UseChat;
}

interface TurnTailOwnerLike {
  readonly turn: {
    readonly turn: number;
    readonly data?: {
      get?(key: string): ChatTurnTailDataLike | undefined;
    };
  };
  readonly sessionId: string;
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
        getSnapshot(): ChatSnapshotLike | undefined;
      };
    };
  };
  effect(install: () => () => void): unknown;
}

interface ProgressEvent {
  seq: number;
  data: { turn?: number; step?: number; chunk?: { type: string } };
}

type ProgressLocation =
  | { readonly kind: 'session' | 'unresolved' }
  | { readonly kind: 'turn'; readonly turn: { readonly status: string } }
  | {
      readonly kind: 'step';
      readonly turn: { readonly status: string };
      readonly step: { readonly status: string };
    };

interface TurnStartMatch {
  event: ProgressEvent;
  location: ProgressLocation;
}

interface RecallProgressState {
  readonly autoOpen: boolean;
  readonly ended: boolean;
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
    // Stop following the auto stream at the first output block, while the
    // visible seat itself stays mounted through the turn for tool dwell.
    'assistant/live-chunk': (event: ProgressEvent) =>
      event.data.chunk?.type === 'block-start' ? stopFirstStepRecall(event) : null,
    'assistant/message': stopFirstStepRecall,
    'tool/call': stopFirstStepRecall,
    'step/end': stopFirstStepRecall,
  },
  start: (): RecallProgressState => ({ autoOpen: true, ended: false }),
  update: (
    context: { readonly state?: RecallProgressState },
    match?: { readonly event?: { readonly type?: string } },
  ): RecallProgressState => ({
    autoOpen: false,
    ended: context.state?.ended === true || match?.event?.type === 'turn/end',
  }),
  buildViewNode(context: {
    key: string;
    id: string;
    state?: RecallProgressState;
    start?: TurnStartMatch;
  }) {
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
      // Keep the seat until the React surface finishes its bounded dwell.
      // Empty seats are display:none via CSS, so completed turns cost no
      // transcript spacing while a just-finished quick search can still hold
      // its minimum visible time.
      visibility: 'visible',
      data: {
        turn: event.data.turn,
        autoOpen: context.state?.autoOpen === true,
        ended: context.state?.ended === true,
      },
    };
  },
};

const noSubscribe = () => () => {};
const EMPTY_LIST: readonly never[] = Object.freeze([]);
const emptyTurnSource = <Value>(): Source<readonly Value[]> => ({
  subscribe: noSubscribe,
  getSnapshot: () => EMPTY_LIST,
});

const EMPTY_MESSAGE_TURNS: ReadonlyMap<string, number> = new Map();
const messageTurnCache = new WeakMap<ChatSnapshotLike, ReadonlyMap<string, number>>();

/** Map each finalized assistant message id to its Turn through the turn-tail nodes. */
function turnsByMessageId(snapshot: ChatSnapshotLike): ReadonlyMap<string, number> {
  let index = messageTurnCache.get(snapshot);
  if (index !== undefined) return index;
  const built = new Map<string, number>();
  for (const node of snapshot.nodes.values?.() ?? []) {
    if (node.kind !== 'turn-tail') continue;
    const messageId = node.data?.closing?.finalNode?.messageId;
    const turn = node.data?.turn;
    if (typeof messageId === 'string' && typeof turn === 'number') {
      built.set(messageId, turn);
    }
  }
  messageTurnCache.set(snapshot, built);
  return built;
}

function messageTurnsOf(snapshot: ChatSnapshotLike | undefined): ReadonlyMap<string, number> {
  return snapshot === undefined ? EMPTY_MESSAGE_TURNS : turnsByMessageId(snapshot);
}

const EMPTY_REFERENCE_SOURCE = emptyTurnSource<readonly PresentedMemory[]>();

interface ProgressViewProps {
  node: { data: { turn: number; autoOpen?: boolean; ended?: boolean } };
  sessionId: string;
}

/** Follow Host-owned activity without storing progress or asking the memory service again. */
async function followRecall(
  sessionId: string,
  turn: number,
  signal: AbortSignal,
  publish: (queries: readonly string[]) => void,
): Promise<void> {
  const params = new URLSearchParams();
  params.set(RECALL_PROGRESS_SESSION_PARAM, sessionId);
  params.set(RECALL_PROGRESS_TURN_PARAM, String(turn));
  const response = await fetchHostRoute(RECALL_PROGRESS_PATH, { method: 'GET', signal }, params);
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

const EMPTY_SEARCH_SOURCE = emptyTurnSource<MemorySearchProgressData>();

export function registerMemoryViews(ctx: MemoryViewContext, autoRecall: Source<boolean>): void {
  const service = ctx.uiConversation;
  if (!service) return;

  const subscribeLocale = ctx.locale.subscribe?.bind(ctx.locale) ?? noSubscribe;
  const localeSnapshot = () => ctx.locale.getSnapshot?.().active ?? 'en';
  const useLocale = () => useSyncExternalStore(subscribeLocale, localeSnapshot);

  const RecallProgress = ({
    node,
    sessionId,
    autoEnabled,
  }: ProgressViewProps & { readonly autoEnabled: boolean }) => {
    const locale = useLocale();
    const { turn } = node.data;
    const [display, setDisplay] = useState<RecallDisplayState>(HIDDEN_RECALL_DISPLAY);
    const toolActive = useRef(false);
    const autoActive = useRef(false);
    const autoFollowing = useRef(false);
    const shownAt = useRef<number | null>(null);
    const seenCalls = useRef<Map<string, string> | null>(null);
    const endedRef = useRef(false);
    endedRef.current = node.data.ended === true;

    const advance = (activity: Parameters<typeof advanceRecallDisplay>[1]): void => {
      setDisplay((state) =>
        endedRef.current
          ? hideRecallDisplay(state)
          : advanceRecallDisplay(state, activity, Date.now()),
      );
    };

    const binding = ctx.sessions?.binding?.(sessionId);
    const snapshot =
      binding === undefined ? undefined : service.binding(binding).target('chat').getSnapshot();
    const source =
      snapshot?.nodes.turnDataSource<MemorySearchProgressData>(turn, MEMORY_SEARCH_PROGRESS_KIND) ??
      EMPTY_SEARCH_SOURCE;
    const entries = useSyncExternalStore(source.subscribe, source.getSnapshot);

    useEffect(() => {
      const previous = seenCalls.current;
      const current = new Map<string, string>();
      const observed: string[] = [];
      let pulse = false;
      for (const entry of entries) {
        const signature = `${entry.startSeq}:${entry.active ? 'active' : `done:${entry.endSeq ?? ''}`}`;
        current.set(entry.id, signature);
        if (previous === null) {
          if (entry.active) {
            pulse = true;
            observed.push(...entry.queries);
          }
        } else if (previous.get(entry.id) !== signature) {
          pulse = true;
          observed.push(...entry.queries);
        }
      }
      for (const entry of entries) {
        if (entry.active) observed.push(...entry.queries);
      }
      seenCalls.current = current;
      const active = entries.some((entry) => entry.active);
      toolActive.current = active;
      advance({ pulse, active: active || autoActive.current, queries: observed });
    }, [entries]);

    // `autoOpen` gates STARTING a watch (historical turns replay false), but
    // must not abort a watch already following the live turn: the first
    // assistant chunk flips it while a fast recall receipt is in flight.
    const shouldFollowAuto =
      autoEnabled && !endedRef.current && (node.data.autoOpen !== false || autoFollowing.current);
    useEffect(() => {
      if (!shouldFollowAuto) {
        autoActive.current = false;
        advance({ pulse: false, active: toolActive.current, queries: [] });
        return;
      }
      autoFollowing.current = true;
      const lifetime = new AbortController();
      let seenQueries: readonly string[] = [];
      autoActive.current = false;
      void followRecall(sessionId, turn, lifetime.signal, (frame) => {
        seenQueries = mergeRecallQueries(seenQueries, frame);
        autoActive.current = true;
        advance({ pulse: true, active: true, queries: seenQueries });
      })
        .catch(() => {})
        .finally(() => {
          if (lifetime.signal.aborted) return;
          autoActive.current = false;
          advance({ pulse: false, active: toolActive.current, queries: [] });
        });
      return () => {
        autoFollowing.current = false;
        lifetime.abort();
      };
    }, [sessionId, turn, shouldFollowAuto]);

    // A closed turn owns no live activity: drop the line at once and never
    // let a late progress frame resurrect it under the completed answer.
    useEffect(() => {
      if (!endedRef.current) return;
      autoActive.current = false;
      setDisplay((state) => hideRecallDisplay(state));
    }, [node.data.ended]);

    // The pure state machine timestamps the frame, but a slow commit can
    // paint the line later; measure the visible dwell from the commit that
    // actually shows it.
    useEffect(() => {
      if (!display.visible) {
        shownAt.current = null;
        return;
      }
      shownAt.current ??= Date.now();
    }, [display.visible]);

    useEffect(() => {
      if (!display.visible || display.hideAt === null || endedRef.current) return;
      const earliest = (shownAt.current ?? Date.now()) + RECALL_MIN_VISIBLE_MS;
      const timer = setTimeout(
        () => setDisplay((state) => hideRecallDisplay(state)),
        Math.max(0, Math.max(display.hideAt, earliest) - Date.now()),
      );
      return () => clearTimeout(timer);
    }, [display.visible, display.hideAt]);

    return !display.visible
      ? null
      : createElement(
          'div',
          { className: css.recallInFlow },
          createElement(RecallStatus, { queries: display.queries, locale }),
        );
  };

  const RecallProgressSlot = (props: ProgressViewProps) => {
    const autoEnabled = useSyncExternalStore(autoRecall.subscribe, autoRecall.getSnapshot);
    return createElement(RecallProgress, {
      ...props,
      autoEnabled,
      key: `${props.sessionId}:${props.node.data.turn}`,
    });
  };

  // Primary entry: the compact reference action in the assistant action row
  // (after feedback, before branch). The slot owner carries only the durable
  // message id; the Chat turn-tail nodes map it back to the owning Turn.
  const ReferenceAction = ({ messageId, useChat }: ReferencesActionProps) => {
    const locale = useLocale();
    const turn = useChat((snapshot) => messageTurnsOf(snapshot).get(messageId));
    const source = useChat((snapshot) =>
      turn === undefined
        ? undefined
        : snapshot.nodes.turnDataSource<readonly PresentedMemory[]>(
            turn,
            MEMORY_REFERENCE_KIND,
          ),
    );
    const active = source ?? EMPTY_REFERENCE_SOURCE;
    const groups = useSyncExternalStore(active.subscribe, active.getSnapshot);
    const memories = useMemo(() => mergeTurnMemories(groups ?? []), [groups]);
    if (!memories.length) return null;
    return createElement(MemoryReferences, { memories, locale, variant: 'action' });
  };

  // Fallback only for turns whose closing assistant carries no durable
  // messageId (interrupted partials or no final answer): those turns render
  // no assistant-actions row, so keep the inline disclosure at the turn tail.
  const TurnReferences = ({ turn, sessionId }: TurnTailOwnerLike) => {
    const locale = useLocale();
    const closing = turn.data?.get?.('turn-tail')?.closing;
    const hasActionRow = closing?.finalNode?.messageId !== undefined;
    const binding = ctx.sessions?.binding?.(sessionId);
    const snapshot =
      binding === undefined ? undefined : service.binding(binding).target('chat').getSnapshot();
    const source =
      snapshot?.nodes.turnDataSource<readonly PresentedMemory[]>(turn.turn, MEMORY_REFERENCE_KIND) ??
      EMPTY_REFERENCE_SOURCE;
    const groups = useSyncExternalStore(source.subscribe, source.getSnapshot);
    const memories = useMemo(() => mergeTurnMemories(groups ?? []), [groups]);
    if (hasActionRow || !memories.length) return null;
    return createElement(
      'div',
      { className: css.referenceInFlow },
      createElement(MemoryReferences, { memories, locale }),
    );
  };

  ctx.effect(() => service.events.register(memoryTurnDefinition));
  // Keep the host's generic rows on compositions that do not expose the footer.
  ctx.slots.inject('conversation.chat.turnTail', function* () {
    yield ctx.slots.register(
      {
        name: 'conversation.chat.turnTail',
        id: FOOTER_ID,
      },
      TurnReferences,
    );
  });
  ctx.slots.inject('conversation.chat.assistant-actions', function* () {
    yield ctx.slots.register(
      {
        name: 'conversation.chat.assistant-actions',
        id: FOOTER_ID,
        order: 25,
      },
      ReferenceAction,
    );
  });
  ctx.slots.inject('conversation.chat.node', function* () {
    yield ctx.slots.register(
      {
        name: 'conversation.chat.node',
        key: RECALL_PROGRESS_KIND,
      },
      RecallProgressSlot,
    );
    yield service.events.register(recallProgressDefinition);
    yield service.events.register(memorySearchProgressDefinition);
  });
}
