import { boundRecallProgressQuery } from '../shared/recall-progress.js';

export const MEMORY_SEARCH_PROGRESS_KIND = 'agentarts-memory-search-progress';
const SEARCH_TOOL = 'huawei_memory_search';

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

/** A live seat outside the host's collapsed work group. Native tool rows still own results. */
export const memorySearchProgressDefinition = {
  kind: MEMORY_SEARCH_PROGRESS_KIND,
  target: 'chat',
  match: {
    'tool/call': ({ data }: SearchEvent) =>
      data.name === SEARCH_TOOL ? claim(directId(data.callId), 'start') : null,
    'tool/result': ({ data }: SearchEvent) => claim(directId(data.message?.source?.callId), 'update'),
    'tool/ptc-dispatch-start': ({ data }: SearchEvent) =>
      data.name === SEARCH_TOOL ? claim(nestedId(data), 'start') : null,
    'tool/ptc-dispatch': ({ data }: SearchEvent) =>
      data.name === SEARCH_TOOL ? claim(nestedId(data), 'update') : null,
  },
  start: (_context: unknown, { event }: { event: SearchEvent }) => searchQueries(event.data.arguments),
  update: () => null,
  buildViewNode(context: {
    key: string;
    id: string;
    state?: readonly string[] | null;
    start?: { event: SearchEvent; location: Location };
  }) {
    if (!context.start || context.state == null) return null;
    const { event, location } = context.start;
    if (location.kind !== 'step' && location.kind !== 'turn') return null;
    // The host republishes resolved locations at the step and turn boundaries,
    // including interrupted calls and batched history replay.
    if (location.turn.status !== 'open' || (location.kind === 'step' && location.step.status !== 'open')) {
      return null;
    }
    return {
      key: context.key,
      id: context.id,
      kind: MEMORY_SEARCH_PROGRESS_KIND,
      target: 'chat',
      anchorSeq: event.seq,
      location,
      groupTree: 'turn',
      visibility: 'visible',
      data: { queries: context.state },
    };
  },
};
