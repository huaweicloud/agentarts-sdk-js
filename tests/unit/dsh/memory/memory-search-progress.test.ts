import { expect, test } from 'vitest';
import { memorySearchProgressDefinition as progress } from '../../../../packages/dsh-agentarts-memory/src/client/memory-search-progress.js';
import { RECALL_PROGRESS_QUERY_MAX_CHARS } from '../../../../packages/dsh-agentarts-memory/src/shared/recall-progress.js';

const tools = ['huawei_memory_search', 'huawei_session_history'] as const;

test.each([
  ...tools.flatMap((name) => [
    ['direct', name, 'tool/call', 'tool/result', 11] as const,
    ['ptc', name, 'tool/ptc-dispatch-start', 'tool/ptc-dispatch', 21] as const,
  ]),
])(
  'publishes hidden %s %s activity through %s and settles on %s',
  (_mode, name, start, finish, seq) => {
    const direct = start === 'tool/call';
    const call = direct
      ? { name, callId: 'search', arguments: '{"query":" Space binding "}' }
      : {
          name,
          rootCallId: 'program',
          subCallId: 'search',
          arguments: { query: ' Space binding ' },
        };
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
  },
);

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

function progressQueries(name: (typeof tools)[number], query: string, seq = 20): readonly string[] {
  const event = { seq, data: { name, callId: 'search', arguments: JSON.stringify({ query }) } };
  return progress.start(undefined, { event }).queries;
}

// Synthetic paths exercise each platform without embedding a developer home.
const unixRoot = '/home';
const macRoot = '/Users';
const windowsRoot = 'C:\\Users';

test('progress display redacts paths, authenticated URLs and command-line secrets for both tools', () => {
  for (const name of tools) {
    const queries = progressQueries(
      name,
      `修复 ${macRoot}/alice/app/src/parser.ts 并排查 https://alice:s3cr3tPass@example.com/a mysql --password hunter2`,
    );
    expect(queries).toHaveLength(1);
    const shown = queries[0]!;
    expect(shown).toContain('修复');
    expect(shown).toContain('~/app/src/parser.ts');
    expect(shown).toContain('https://[redacted]@example.com/a');
    expect(shown).not.toContain('alice');
    expect(shown).not.toContain('s3cr3tPass');
    expect(shown).not.toContain('hunter2');
  }
});

test('progress display strips Unix, macOS and Windows home prefixes but keeps relative paths', () => {
  for (const name of tools) {
    for (const [query, expected, leaked] of [
      [`修复 ${macRoot}/alice/app/src/parser.ts 报错`, '修复 ~/app/src/parser.ts 报错', 'alice'],
      [`修复 ${unixRoot}/bob/work/app.ts 报错`, '修复 ~/work/app.ts 报错', 'bob'],
      [`修复 ${windowsRoot}\\carol\\work\\app.ts 报错`, '修复 ~\\work\\app.ts 报错', 'carol'],
      ['检查 packages/app/src/parser.ts 报错', '检查 packages/app/src/parser.ts 报错', '~/'],
    ] as const) {
      const queries = progressQueries(name, query);
      expect(queries).toEqual([expected]);
      expect(queries[0]).not.toContain(leaked);
    }
  }
});

test('progress display omits queries that are entirely sensitive', () => {
  const privateKey = '-----BEGIN PRIVATE KEY-----\nMIIEsecretbody\n-----END PRIVATE KEY-----';
  for (const name of tools) {
    for (const query of [
      privateKey,
      'https://alice:s3cr3tPass@example.com/callback',
      '--password hunter2',
      'password=hunter2',
    ]) {
      expect(progressQueries(name, query)).toEqual([]);
    }
  }
});

test('progress display redacts before truncating at the shared cap', () => {
  // Truncating first would leave "alice" and the secret inside the first 200 units.
  const query = 'x'.repeat(170) + ' https://alice:s3cr3tPass@example.com/callback';
  for (const name of tools) {
    const queries = progressQueries(name, query);
    expect(queries).toHaveLength(1);
    const shown = queries[0]!;
    expect(shown.length).toBeLessThanOrEqual(RECALL_PROGRESS_QUERY_MAX_CHARS);
    expect(shown).not.toContain('alice');
    expect(shown).not.toContain('s3cr3tPass');
    expect(shown).toContain('https://[redacted]@');
  }
});
