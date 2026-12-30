import { expect, test } from 'vitest';
import { memorySearchProgressDefinition as progress } from '../../../../packages/dsh-agentarts-memory/src/client/memory-search-progress.js';

const search = { name: 'huawei_memory_search' };

test.each([
  {
    start: 'tool/call',
    finish: 'tool/result',
    call: { ...search, callId: 'search', arguments: '{"query":" Space binding "}' },
    result: { message: { source: { callId: 'search' } } },
  },
  {
    start: 'tool/ptc-dispatch-start',
    finish: 'tool/ptc-dispatch',
    call: { ...search, rootCallId: 'program', subCallId: 'search', arguments: { query: ' Space binding ' } },
    result: { ...search, rootCallId: 'program', subCallId: 'search' },
  },
] as const)('projects live $start outside the work group until $finish or interruption', ({ start, finish, call, result }) => {
  const event = { seq: 11, data: call };
  const startClaim = progress.match[start](event);
  const resultClaim = progress.match[finish]({ seq: 12, data: result });
  expect(startClaim).toEqual({ id: resultClaim?.id, role: 'start' });
  expect(resultClaim?.role).toBe('update');
  expect(progress.match[start]({ ...event, data: { ...call, name: 'read_file' } })).toBeNull();

  const context = {
    key: 'live-search',
    id: startClaim!.id,
    state: progress.start(undefined, { event }),
    start: {
      event,
      location: { kind: 'step' as const, turn: { status: 'open' }, step: { status: 'open' } },
    },
  };
  expect(progress.buildViewNode(context)).toMatchObject({
    anchorSeq: 11, visibility: 'visible', groupTree: 'turn', data: { queries: ['Space binding'] },
  });
  expect(progress.buildViewNode({ ...context, state: progress.update() })).toBeNull();
  context.start.location.step.status = 'closed';
  expect(progress.buildViewNode(context)).toBeNull();
  context.start.location.step.status = 'open';
  context.start.location.turn.status = 'closed';
  expect(progress.buildViewNode(context)).toBeNull();
});

test('a dispatched search with malformed arguments shows progress without query text', () => {
  const event = { seq: 11, data: { ...search, callId: 'search', arguments: '{invalid' } };
  expect(progress.start(undefined, { event })).toEqual([]);
});
