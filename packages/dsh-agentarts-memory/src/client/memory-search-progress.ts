import { boundRecallProgressQuery } from '../shared/recall-progress.js';

export const MEMORY_SEARCH_PROGRESS_KIND = 'agentarts-memory-search-progress';
const MEMORY_SEARCH_TOOL = 'huawei_memory_search';
const SESSION_HISTORY_TOOL = 'huawei_session_history';

export interface MemorySearchProgressData {
  readonly id: string;
  readonly queries: readonly string[];
  readonly active: boolean;
  readonly startSeq: number;
  readonly endSeq?: number;
}

interface SearchEvent {
  seq: number;
  data: {
    name?: unknown;
    callId?: unknown;
    rootCallId?: unknown;
    subCallId?: unknown;
    arguments?: unknown;
    message?: { source?: { callId?: unknown } };
  };
}

type Location =
  | { kind: 'session' | 'unresolved' }
  | { kind: 'turn'; turn: { status: string } }
  | { kind: 'step'; turn: { status: string }; step: { status: string } };

function directId(callId: unknown): string | undefined {
  return typeof callId === 'string' && callId ? JSON.stringify(['call', callId]) : undefined;
}

function nestedId({ rootCallId, subCallId }: SearchEvent['data']): string | undefined {
  if (typeof rootCallId !== 'string' || !rootCallId || typeof subCallId !== 'string' || !subCallId) {
    return undefined;
  }
  return JSON.stringify(['ptc', rootCallId, subCallId]);
}

function claim(id: string | undefined, role: 'start' | 'update') {
  return id === undefined ? null : { id, role };
}

function isRecallTool(name: unknown): boolean {
  return name === MEMORY_SEARCH_TOOL || name === SESSION_HISTORY_TOOL;
}

function searchQueries(args: unknown): readonly string[] {
  let value: unknown = args;
  if (typeof args === 'string') {
    try {
      value = JSON.parse(args);
    } catch {
      return [];
    }
  }
  if (typeof value !== 'object' || value === null || !('query' in value)) return [];
  const query = boundRecallProgressQuery(typeof value.query === 'string' ? value.query.trim() : value.query);
  return query === undefined ? [] : [query];
}

interface SearchProgressState extends MemorySearchProgressData {}

interface SearchProgressContext {
  readonly key: string;
  readonly id: string;
  readonly state?: SearchProgressState;
  readonly start?: { readonly event: SearchEvent; readonly location: Location };
}

/**
 * Publish one hidden, turn-indexed activity record per memory/session search
 * call. The visible turn status subscribes to these records through DSH's
 * `turnDataSource`, so multiple calls share one rotating line and a finished
 * call remains available for the presentation dwell without changing the
 * tool event stream.
 */
export const memorySearchProgressDefinition = {
  kind: MEMORY_SEARCH_PROGRESS_KIND,
  target: 'chat',
  match: {
    'tool/call': ({ data }: SearchEvent) =>
      isRecallTool(data.name) ? claim(directId(data.callId), 'start') : null,
    'tool/result': ({ data }: SearchEvent) => claim(directId(data.message?.source?.callId), 'update'),
    'tool/ptc-dispatch-start': ({ data }: SearchEvent) =>
      isRecallTool(data.name) ? claim(nestedId(data), 'start') : null,
    'tool/ptc-dispatch': ({ data }: SearchEvent) =>
      isRecallTool(data.name) ? claim(nestedId(data), 'update') : null,
  },
  start: (
    _context: unknown,
    { event }: { readonly event: SearchEvent },
  ): SearchProgressState => {
    const { data } = event;
    return {
      id:
        directId(data.callId) ??
        nestedId(data) ??
        JSON.stringify(['event', event.seq]),
      queries: searchQueries(data.arguments),
      active: true,
      startSeq: event.seq,
    };
  },
  update: (
    context: { readonly state: SearchProgressState },
    { event }: { readonly event: SearchEvent },
  ): SearchProgressState => {
    if (!context.state.active) return context.state;
    return {
      ...context.state,
      active: false,
      endSeq: event.seq,
    };
  },
  buildViewNode(context: SearchProgressContext) {
    if (!context.start || context.state === undefined) return null;
    const { event, location } = context.start;
    return {
      key: context.key,
      id: context.id,
      kind: MEMORY_SEARCH_PROGRESS_KIND,
      target: 'chat',
      anchorSeq: event.seq,
      location,
      visibility: 'hidden',
      data: context.state,
    };
  },
};
