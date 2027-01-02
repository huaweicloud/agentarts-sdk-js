import { expect, test } from 'vitest';
import {
  HIDDEN_RECALL_DISPLAY,
  RECALL_MAX_QUERIES,
  RECALL_MAX_DWELL_MS,
  RECALL_MIN_VISIBLE_MS,
  RECALL_QUERY_CYCLE_MS,
  advanceRecallDisplay,
  hideRecallDisplay,
  mergeRecallQueries,
} from '../../../../packages/dsh-agentarts-memory/src/client/recall-display.js';

test('a quick search keeps its query visible for the minimum dwell', () => {
  const shown = advanceRecallDisplay(
    HIDDEN_RECALL_DISPLAY,
    { pulse: true, active: true, queries: ['Aurora'] },
    1_000,
  );
  expect(shown).toMatchObject({
    visible: true,
    queries: ['Aurora'],
    active: true,
    hideAt: null,
  });

  const settled = advanceRecallDisplay(
    shown,
    { pulse: true, active: false, queries: ['Aurora'] },
    1_050,
  );
  expect(settled.hideAt).toBe(1_050 + RECALL_MIN_VISIBLE_MS);
  expect(hideRecallDisplay(settled)).toBe(HIDDEN_RECALL_DISPLAY);
});

test('multiple queries rotate before the line is dismissed', () => {
  let state = advanceRecallDisplay(
    HIDDEN_RECALL_DISPLAY,
    { pulse: true, active: true, queries: ['memory query'] },
    0,
  );
  state = advanceRecallDisplay(
    state,
    { pulse: true, active: true, queries: ['session query'] },
    100,
  );
  state = advanceRecallDisplay(
    state,
    { pulse: true, active: false, queries: ['another memory query'] },
    200,
  );
  expect(state.queries).toEqual(['memory query', 'session query', 'another memory query']);
  expect(state.hideAt).toBe(RECALL_QUERY_CYCLE_MS * 3);
});

test('a long search keeps at most a short grace after it becomes inactive', () => {
  const shown = advanceRecallDisplay(
    HIDDEN_RECALL_DISPLAY,
    { pulse: true, active: true, queries: ['slow query'] },
    0,
  );
  const settled = advanceRecallDisplay(
    shown,
    { pulse: false, active: false, queries: [] },
    4_000,
  );
  expect(settled.hideAt).toBe(4_000 + RECALL_MIN_VISIBLE_MS);
});

test('the rotating query list is distinct and bounded', () => {
  const queries = Array.from({ length: RECALL_MAX_QUERIES + 3 }, (_, index) => `q${index}`);
  expect(mergeRecallQueries(['q0', 'q1'], ['q1', 'q2', 'q0'])).toEqual(['q0', 'q1', 'q2']);
  expect(mergeRecallQueries(queries, ['latest'])).toEqual([
    ...queries.slice(-(RECALL_MAX_QUERIES - 1)),
    'latest',
  ]);
});

test('dwell is capped even for a large number of calls', () => {
  const queries = Array.from({ length: RECALL_MAX_QUERIES }, (_, index) => `q${index}`);
  const state = advanceRecallDisplay(
    HIDDEN_RECALL_DISPLAY,
    { pulse: true, active: false, queries },
    0,
  );
  expect(state.hideAt).toBe(RECALL_MAX_DWELL_MS);
});
