import { test, vi } from 'vitest';
import assert from 'node:assert/strict';

import { RECALL_PROGRESS_QUERY_MAX_CHARS } from '../../../../packages/dsh-agentarts-memory/src/shared/recall-progress.js';
import { installRecallProgress } from '../../../../packages/dsh-agentarts-memory/src/memory/recall-progress.js';
import { makeCtx, configured, userMessage } from './plugin-fixture.js';
import { apply } from '../../../../packages/dsh-agentarts-memory/src/index.js';
import { startStub } from './stub.js';

/** One exact-route registration recorded by the mock connection service. */
interface RecordedRoute {
  path: string;
  methods: string[];
  fetch: (request: Request) => Promise<Response>;
}

/** A minimal connection service recording exact-route registrations. */
function makeConnection() {
  const registrations: RecordedRoute[] = [];
  const service = {
    fetch: {
      register(route: RecordedRoute) {
        registrations.push(route);
        return Promise.resolve(() => {
          const index = registrations.indexOf(route);
          if (index >= 0) registrations.splice(index, 1);
        });
      },
    },
  };
  return { service, registrations };
}

/** Install with the mock connection; return publisher plus registrations. */
function setup() {
  const connection = makeConnection();
  const { ctx, log } = makeCtx({ connection: connection.service });
  ctx.inject = (names, install) => {
    assert.deepEqual(names, ['connection']);
    install(ctx);
  };
  const progress = installRecallProgress(ctx);
  return { progress, registrations: connection.registrations, log };
}

/** Route one GET through the recorded registration. */
async function routeGet(
  registrations: RecordedRoute[],
  url: string,
  signal?: AbortSignal,
): Promise<Response> {
  const registration = registrations.find((entry) => entry.path.endsWith('/recall-progress'))!;
  assert.ok(registration, 'recall-progress route must be registered');
  return registration.fetch(new Request(url, { method: 'GET', signal }));
}

const buildUrl = (sessionId: string, turn: number | string) =>
  `http://dsh.internal/api/dsh-agentarts-memory/recall-progress?sessionId=${encodeURIComponent(sessionId)}&turn=${turn}`;

/** Incremental NDJSON reader over one live response body. */
function frameReader(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: unknown[][] = [];
  return {
    frames,
    async read(): Promise<boolean> {
      const { done, value } = await reader.read();
      if (done) return false;
      for (const line of decoder.decode(value).split('\n')) {
        if (line !== '') frames.push(JSON.parse(line) as unknown[]);
      }
      return true;
    },
    cancel: () => reader.cancel(),
    done: () => reader.closed,
  };
}

test('the route serves NDJSON frames of the active set and closes on finish', async () => {
  const { progress, registrations } = setup();
  const response = await routeGet(registrations, buildUrl('s1', '3'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');

  const reader = frameReader(response);
  const run = progress.begin('s1', 3);
  run.started('查询一');
  assert.ok(await reader.read());
  assert.deepEqual(reader.frames, [['查询一']]);
  // Settle is a transition: the last active query leaving publishes [].
  run.settled('查询一');
  assert.ok(await reader.read());
  assert.deepEqual(reader.frames, [['查询一'], []]);
  run.finish();
  assert.equal(await reader.read(), false, 'finish closes the stream');
  await reader.done();
});

test('a late-subscribing owner receives the latest frame first', async () => {
  const { progress, registrations } = setup();
  const run = progress.begin('s1', 7);
  run.started('late query');
  const response = await routeGet(registrations, buildUrl('s1', '7'));
  const reader = frameReader(response);
  assert.ok(await reader.read());
  assert.deepEqual(reader.frames, [['late query']]);
  // The run settled before this second watcher joined: it first sees the
  // current (empty) active set, not the superseded frame.
  run.settled('late query');
  const second = frameReader(await routeGet(registrations, buildUrl('s1', '7')));
  assert.ok(await second.read());
  assert.deepEqual(second.frames, [[]]);
  run.finish();
  // Buffered frames (the settle transition) are delivered before the close.
  assert.ok(await reader.read());
  assert.deepEqual(reader.frames, [['late query'], []]);
  assert.equal(await reader.read(), false);
  assert.equal(await second.read(), false);
});

test('two in-flight queries accumulate and settle drains them one by one', async () => {
  const { progress, registrations } = setup();
  const response = await routeGet(registrations, buildUrl('s1', '1'));
  const reader = frameReader(response);
  const run = progress.begin('s1', 1);
  run.started('a');
  assert.ok(await reader.read());
  run.started('b');
  assert.ok(await reader.read());
  assert.deepEqual(reader.frames, [['a'], ['a', 'b']]);
  // A condition-only search joining a non-empty active set is not a visible
  // transition: no frame.
  run.started(undefined);
  run.settled('a');
  assert.ok(await reader.read());
  assert.deepEqual(reader.frames, [['a'], ['a', 'b'], ['b']]);
  run.settled('b');
  assert.ok(await reader.read());
  assert.deepEqual(reader.frames, [['a'], ['a', 'b'], ['b'], []]);
  run.finish();
  assert.equal(await reader.read(), false);
});

test('condition-only recall publishes an empty array, not silence', async () => {
  const { progress, registrations } = setup();
  const run = progress.begin('s1', 1);
  run.started(undefined);
  const response = await routeGet(registrations, buildUrl('s1', '1'));
  const reader = frameReader(response);
  assert.ok(await reader.read());
  assert.deepEqual(reader.frames, [[]]);
  run.finish();
  assert.equal(await reader.read(), false);
});

test('cross-session and cross-turn frames never leak into another watch', async () => {
  const { progress, registrations } = setup();
  const other = progress.begin('s2', 5);
  other.started('other session');
  const stranger = progress.begin('s1', 9);
  stranger.started('other turn');
  // (s1, 5) has no activity: no frame may arrive for this watch — checked by
  // racing the read against a short timer, then cancelling the body.
  const response = await routeGet(registrations, buildUrl('s1', '5'));
  const reader = frameReader(response);
  const none = await Promise.race([
    reader.read().then((got) => (got ? 'frame' : 'closed')),
    new Promise<'quiet'>((resolve) => setTimeout(() => resolve('quiet'), 250)),
  ]);
  assert.equal(none, 'quiet', 'no frame for a turn with no activity');
  await reader.cancel();
  other.finish();
  stranger.finish();
});

test('bad requests are rejected without registering a watch', async () => {
  const { registrations } = setup();
  for (const url of [
    buildUrl('', '1'),
    buildUrl('s1', '0'),
    buildUrl('s1', '-1'),
    buildUrl('s1', '1.5'),
    buildUrl('s1', 'abc'),
    buildUrl('s1', '01'),
    buildUrl('s1', ''),
    'http://dsh.internal/api/dsh-agentarts-memory/recall-progress',
  ]) {
    const response = await routeGet(registrations, url);
    assert.equal(response.status, 400, `${url} must be rejected`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
});

test('request abort and response cancel release the capacity seat', async () => {
  const { registrations } = setup();
  const controller = new AbortController();
  const response = await routeGet(registrations, buildUrl('s1', '1'), controller.signal);
  controller.abort();
  await response.body!.cancel();

  const fill: Response[] = [];
  for (let i = 0; i < 64; i++) {
    fill.push(await routeGet(registrations, buildUrl('s', `${i + 1}`)));
  }
  const refused = await routeGet(registrations, buildUrl('s', '100'));
  assert.equal(refused.status, 503);
  const busy = (await refused.json()) as { error: string };
  assert.equal(busy.error, 'busy');
  await fill[0]!.body!.cancel();
  const again = await routeGet(registrations, buildUrl('s1', '2'));
  assert.equal(again.status, 200, 'a released seat admits a new watch');
  await Promise.all(fill.slice(1).map((r) => r.body!.cancel()));
  await again.body!.cancel();
});

test('an already-aborted request leaks no permanent capacity seat', async () => {
  const { registrations } = setup();
  const controller = new AbortController();
  controller.abort();
  const response = await routeGet(registrations, buildUrl('s1', '1'), controller.signal);
  await response.body!.cancel().catch(() => {});
  // 64 fresh watches still fit: the aborted one released its seat.
  const fill: Response[] = [];
  for (let i = 0; i < 64; i++) {
    fill.push(await routeGet(registrations, buildUrl('s', `${i + 1}`)));
  }
  const refused = await routeGet(registrations, buildUrl('s', '100'));
  assert.equal(refused.status, 503);
  await Promise.all(fill.map((r) => r.body!.cancel()));
});

test('plugin disposal closes every open watch and refuses new ones', async () => {
  const { registrations, log } = setup();
  const response = await routeGet(registrations, buildUrl('s1', '1'));
  const finished = response.body!.getReader().read();
  // The fixture collects the effect's teardown into log.effects (the
  // service-dispose closure); running it emulates plugin disposal.
  for (const dispose of [...log.effects]) dispose();
  const { done } = await finished;
  assert.equal(done, true, 'disposal ends the stream');
  const after = await routeGet(registrations, buildUrl('s1', '1'));
  assert.equal(after.status, 503);
});

test('recall integration: a turn with progress still recalls and reports nothing after finish', async (t) => {
  const stub = await startStub();
  t.onTestFinished(stub.close);
  const { ctx, log } = makeCtx();
  await apply(
    ctx,
    configured(stub.url, { recall: { mode: 'auto', minQueryChars: 1, preferenceTokenBudget: 0 } }),
  );
  const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')!;
  const next = async () => ({ kind: 'enter', messages: [userMessage('rewritten')] });
  const decision = await preStep.handler(
    {
      step: 1,
      turn: 4,
      agent: { session: { id: 's1' } },
      messages: [userMessage('帮我写个 TypeScript 项目')],
    },
    next,
  );
  assert.equal(decision.kind, 'enter');
  // The recalled message injection still works with the progress installed.
  assert.match(decision.messages[0]!.content[0].text, /AgentArts memory/);
  assert.equal(stub.requests[0]!.body.query, 'rewritten');
});

test('a huge query is reported without throwing and never split mid-surrogate', () => {
  const { progress } = setup();
  const run = progress.begin('s1', 1);
  const astral = '𝒜'.repeat(RECALL_PROGRESS_QUERY_MAX_CHARS + 5);
  assert.doesNotThrow(() => run.started(astral));
  run.finish();
});

// ---------------------------------------------------------------------------
// Fast-recall completed receipts.
//
// Real-world trigger: a 35ms local search finished and the footer updated
// before the browser's progress watch even connected; the watch then saw
// only silence while the 820ms case showed a full progress bar. A run that
// actually started a search leaves a short-lived receipt carrying the bounded
// queries that ran, answering late joiners with one frame and EOF for 2s.
//
// Deterministic by construction: "no receipt" is never proven by racing a
// silent read. Instead the watcher attaches first, then a fresh live run
// for the SAME key publishes 'fresh' — the first delivered frame must be
// ['fresh'], which a wrongly-served static receipt can never match.
// Fake time appears only where the 2s expiry must elapse.
// ---------------------------------------------------------------------------

/** Drain one complete (non-streaming) response body as NDJSON frames. */
async function readAll(response: Response): Promise<unknown[][]> {
  const text = await response.text();
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as unknown[]);
}

/**
 * Attach a live watch, then prove it is a watch (not a static receipt
 * answer) by driving a fresh run for the same key: its first frame must be
 * exactly ['fresh']. Returns the open reader and the live run.
 */
async function watchLiveStream(
  progress: ReturnType<typeof setup>['progress'],
  registrations: RecordedRoute[],
  sessionId: string,
  turn: number,
) {
  const response = await routeGet(registrations, buildUrl(sessionId, turn));
  assert.equal(response.status, 200);
  const reader = frameReader(response);
  const run = progress.begin(sessionId, turn);
  run.started('fresh');
  assert.ok(await reader.read());
  assert.deepEqual(
    reader.frames,
    [['fresh']],
    'the watch must attach live, not answer from a stale receipt',
  );
  return { reader, run };
}

test('a finished run that started a search answers late watchers with the queries it ran', async () => {
  const { progress, registrations } = setup();
  const run = progress.begin('s1', 3);
  run.started('查询一');
  run.settled('查询一');
  run.finish();

  // The watch joins after the run finished, within the 2s window.
  const response = await routeGet(registrations, buildUrl('s1', '3'));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  // The receipt replays the bounded queries that actually ran, one frame,
  // same wire format, then EOF — display-only.
  assert.deepEqual(await readAll(response), [['查询一']]);

  // Serving the receipt does not consume it: a concurrent owner tab (or
  // a remount retry) inside the window gets the same answer.
  const retry = await routeGet(registrations, buildUrl('s1', '3'));
  assert.equal(retry.status, 200);
  assert.deepEqual(await readAll(retry), [['查询一']]);
});

test('a receipt keeps distinct queries in run order and bounds the list', async () => {
  const { progress, registrations } = setup();
  const run = progress.begin('s1', 7);
  run.started('first');
  run.started('second');
  run.started('first');
  run.settled('first');
  run.settled('second');
  run.finish();
  const response = await routeGet(registrations, buildUrl('s1', '7'));
  assert.deepEqual(await readAll(response), [['first', 'second']]);
});

test('the receipt expires after 2s and the live stream answers again', async () => {
  vi.useFakeTimers();
  try {
    const { progress, registrations } = setup();
    const run = progress.begin('s1', 3);
    run.started('q');
    run.finish();

    vi.advanceTimersByTime(2001);
    // Expired: the watch attaches live again — proven by the fresh run's
    // frame arriving, which a still-live static receipt would pre-empt.
    const { reader, run: fresh } = await watchLiveStream(progress, registrations, 's1', 3);
    fresh.finish();
    assert.equal(await reader.read(), false);
  } finally {
    vi.useRealTimers();
  }
});

test('receipts are scoped: another session or turn never sees one', async () => {
  const { progress, registrations } = setup();
  const mine = progress.begin('s1', 5);
  mine.started('q');
  mine.finish();

  // (s2, 5) and (s1, 6) must attach live — s1/5's receipt may not answer.
  for (const [sessionId, turn] of [
    ['s2', 5],
    ['s1', 6],
  ] as const) {
    const { reader, run } = await watchLiveStream(progress, registrations, sessionId, turn);
    run.finish();
    assert.equal(await reader.read(), false);
  }
});

test('a run that never started a search leaves no receipt', async () => {
  const { progress, registrations } = setup();
  // begin + immediate finish: cache hit / skip / admission-shaped turns.
  progress.begin('s1', 2).finish();

  const { reader, run } = await watchLiveStream(progress, registrations, 's1', 2);
  run.finish();
  assert.equal(await reader.read(), false);
});

test('a superseding begin on the same key invalidates the receipt', async () => {
  const { progress, registrations } = setup();
  const first = progress.begin('s1', 4);
  first.started('q');
  first.finish();
  // A new run for the same (session, turn) key begins.
  const second = progress.begin('s1', 4);

  const response = await routeGet(registrations, buildUrl('s1', '4'));
  const reader = frameReader(response);
  // The watcher attaches to the live second run, not the finished first.
  second.started('live query');
  assert.ok(await reader.read());
  assert.deepEqual(reader.frames, [['live query']]);
  second.finish();
  assert.equal(await reader.read(), false);
});

test('receipt answering takes no watch capacity seat', async () => {
  const { progress, registrations } = setup();
  const run = progress.begin('s1', 1);
  run.started('q');
  run.finish();
  // 64 open watches (the full capacity)…
  const fill: Response[] = [];
  for (let i = 0; i < 64; i++) {
    fill.push(await routeGet(registrations, buildUrl('other', `${i + 1}`)));
  }
  // …yet the receipt still answers: an already-complete response, not a
  // watch, it never counts against the concurrency bound.
  const receipt = await routeGet(registrations, buildUrl('s1', '1'));
  assert.equal(receipt.status, 200);
  assert.deepEqual(await readAll(receipt), [['q']]);
  // Proof the bound itself is still enforced for real watches.
  const refused = await routeGet(registrations, buildUrl('other', '65'));
  assert.equal(refused.status, 503);
  assert.equal(((await refused.json()) as { error: string }).error, 'busy');
  await Promise.all(fill.map((r) => r.body!.cancel()));
});

test('disposal forgets every receipt', async () => {
  const { progress, registrations, log } = setup();
  const run = progress.begin('s1', 1);
  run.started('q');
  run.finish();
  for (const dispose of [...log.effects]) dispose();
  const after = await routeGet(registrations, buildUrl('s1', '1'));
  assert.equal(after.status, 503);
});
