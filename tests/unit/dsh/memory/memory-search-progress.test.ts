import { expect, test } from 'vitest';
import { memorySearchProgressDefinition as progress } from '../../../../packages/dsh-agentarts-memory/src/client/memory-search-progress.js';

const tools = ['huawei_memory_search', 'huawei_session_history'] as const;

test.each([
  ...tools.flatMap((name) => [
    ['direct', name, 'tool/call', 'tool/result', 11] as const,
    ['ptc', name, 'tool/ptc-dispatch-start', 'tool/ptc-dispatch', 21] as const,
  ]),
])('publishes hidden %s %s activity through %s and settles on %s', (_mode, name, start, finish, seq) => {
  const direct = start === 'tool/call';
  const call = direct
    ? { name, callId: 'search', arguments: '{"query":" Space binding "}' }
    : { name, rootCallId: 'program', subCallId: 'search', arguments: { query: ' Space binding ' } };
  const result = direct
    ? { message: { source: { callId: 'search' } } }
    : { name, rootCallId: 'program', subCallId: 'search' };
  const event = { seq, data: call };
  const startClaim = progress.match[start](event);
  const resultEvent = { seq: seq + 1, data: result };
  const resultClaim = progress.match[finish](resultEvent);
  expect(startClaim).toEqual({ id: resultClaim?.id, role: 'start' });
  expect(resultClaim?.role).toBe('update');
  expect(progress.match[start]({ ...event, data: { ...call, name: 'read_file' } })).toBeNull();

  const state = progress.start(undefined, { event });
  const context = {
    key: 'live-search',
    id: startClaim!.id,
    state,
    start: {
      event,
      location: { kind: 'step' as const, turn: { status: 'open' }, step: { status: 'open' } },
    },
  };
  expect(progress.buildViewNode(context)).toMatchObject({
    anchorSeq: seq,
    visibility: 'hidden',
    data: { queries: ['Space binding'], active: true, startSeq: seq },
  });
  const settled = progress.update({ ...context, state }, { event: resultEvent });
  expect(settled).toMatchObject({ active: false, endSeq: seq + 1 });
  expect(progress.buildViewNode({ ...context, state: settled })?.data).toBe(settled);
});

test('a recall call with malformed arguments still publishes generic activity', () => {
  const event = {
    seq: 11,
    data: { name: 'huawei_memory_search', callId: 'search', arguments: '{invalid' },
  };
  expect(progress.start(undefined, { event })).toMatchObject({
    queries: [],
    active: true,
  });
});

test('session-history reads by session id do not invent a query', () => {
  const event = {
    seq: 12,
    data: {
      name: 'huawei_session_history',
      callId: 'history',
      arguments: JSON.stringify({ session_id: 'session-one', limit: 8 }),
    },
  };
  expect(progress.start(undefined, { event })).toMatchObject({
    queries: [],
    active: true,
  });
});

test('saving a memory does not publish recall activity', () => {
  const event = {
    seq: 13,
    data: { name: 'huawei_memory_save', callId: 'save', arguments: '{"content":"note"}' },
  };
  expect(progress.match['tool/call'](event)).toBeNull();
});
