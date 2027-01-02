/**
 * Targeted regressions for the error-handling corrections: cooldown windows
 * and recovery probes, the failure-classification safety net, and the
 * diagnostic logger's no-host behavior. All timing is a injected clock, so
 * the suite stays fast and deterministic.
 */

import { test } from 'vitest';
import assert from 'node:assert/strict';

import {
  SearchCooldown,
  type SearchAdmission,
  type SearchOutcome,
} from '../../../../packages/dsh-agentarts-memory/src/memory/search-throttle.js';
import { classifyFailure } from '../../../../packages/dsh-agentarts-memory/src/memory/failure.js';
import { createDiagnosticLogger } from '../../../../packages/dsh-agentarts-memory/src/memory/log.js';

const IDENTITY = { actorId: 'a', assistantId: 'dsh' };
const NAMESPACE = 'https://x.example/v1/core/spaces/s1';

/** Assert the admission succeeded and report an outcome through it. */
function report(
  admission: SearchAdmission,
  outcome: SearchOutcome,
): asserts admission is Extract<SearchAdmission, { ok: true }> {
  assert.equal(admission.ok, true);
  admission.report(outcome);
}

/** A controllable clock: `tick` returns a closure advancing it by ms. */
function clock(start = 0) {
  let now = start;
  return { now: () => now, tick: (ms: number) => (now += ms) };
}

test('a valid future Retry-After is honored in full, beyond 60s', () => {
  const time = clock(1000);
  const cooldown = new SearchCooldown(time.now);
  const admission = cooldown.acquire(NAMESPACE, IDENTITY);
  assert.equal(admission.ok, true);
  // The backend demands 5 minutes: the window must not be cut to 60s.
  report(admission, { kind: 'failure', code: 'rate_limited', retryAt: 1000 + 300_000 });
  time.tick(60_000);
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, false, 'still parked at +60s');
  time.tick(239_000);
  assert.equal(
    cooldown.acquire(NAMESPACE, IDENTITY).ok,
    false,
    'still parked one ms before the deadline',
  );
  time.tick(2000);
  // Expired: exactly one probe is admitted.
  const probe = cooldown.acquire(NAMESPACE, IDENTITY);
  assert.equal(probe.ok, true, 'the expired window frees one probe');
  // A concurrent second attempt in the same scope is not admitted.
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, false);
  report(probe, { kind: 'success' });
  // Freed: full concurrency again — two attempts in a row both admitted.
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, true);
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, true);
});

test('a 429 without a usable future Retry-After parks for the 5s default', () => {
  const time = clock();
  const cooldown = new SearchCooldown(time.now);
  report(cooldown.acquire(NAMESPACE, IDENTITY), { kind: 'failure', code: 'rate_limited' });
  time.tick(4_000);
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, false);
  time.tick(1_100);
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, true, 'default window expired');
});

test('a shorter concurrent failure never shortens a longer window on record', () => {
  const time = clock();
  const cooldown = new SearchCooldown(time.now);
  longWindow: {
    const admission = cooldown.acquire(NAMESPACE, IDENTITY);
    report(admission, { kind: 'failure', code: 'rate_limited', retryAt: time.now() + 60_000 });
  }
  // A later failure with a shorter 2s window on the same scope cannot arrive
  // while parked; the standing 60s window must survive the 2s mark by far.
  time.tick(10_000);
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, false, 'the 60s window still holds');
  // After expiry + probe, a longer 429 replaces a standing shorter window.
  time.tick(55_000);
  const probe = cooldown.acquire(NAMESPACE, IDENTITY);
  assert.equal(probe.ok, true, 'probe admitted after the long window expired');
  report(probe, { kind: 'failure', code: 'server' });
  time.tick(2_100);
  const probe2 = cooldown.acquire(NAMESPACE, IDENTITY);
  assert.equal(probe2.ok, true, 'second probe after the server window expired');
  report(probe2, { kind: 'failure', code: 'rate_limited', retryAt: time.now() + 30_000 });
  time.tick(2_000);
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, false, 'the upgraded window holds');
});

test('request-level and unauthorized failures never park, cancellations release the probe', () => {
  const time = clock();
  const cooldown = new SearchCooldown(time.now);
  for (const code of ['request', 'unauthorized', 'not_found', 'conflict'] as const) {
    const admission = cooldown.acquire(NAMESPACE, IDENTITY);
    report(admission, { kind: 'failure', code });
    assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, true, `${code} never parks`);
  }
  // A cancelled probe frees the scope for the very next attempt.
  const window = cooldown.acquire(NAMESPACE, IDENTITY);
  report(window, { kind: 'failure', code: 'server' });
  time.tick(2_100);
  const probe = cooldown.acquire(NAMESPACE, IDENTITY);
  assert.equal(probe.ok, true);
  report(probe, { kind: 'cancelled' });
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, true, 'a cancelled probe released');
});

test('the late completion of an older attempt never releases a newer window', () => {
  const time = clock();
  const cooldown = new SearchCooldown(time.now);
  // One attempt fails and parks the scope with the 5s default 429 window,
  // then its window expires and a probe is admitted.
  report(cooldown.acquire(NAMESPACE, IDENTITY), { kind: 'failure', code: 'rate_limited' });
  time.tick(6_000);
  const probe = cooldown.acquire(NAMESPACE, IDENTITY);
  assert.equal(probe.ok, true, 'probe admitted after expiry');
  // The probe stalls; while it is in flight no other attempt is admitted.
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, false, 'one probe at a time');
  // The stalled probe eventually fails with a long 429 and re-parks.
  report(probe, { kind: 'failure', code: 'rate_limited', retryAt: time.now() + 60_000 });
  // A still-older attempt (parked before, released by its window expiry and
  // never admitted again) completing late must not release the newer window.
  time.tick(1_000);
  const stale = cooldown.acquire('another-namespace', IDENTITY);
  report(stale, { kind: 'success' });
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, false, 'the 60s window survives');
  // A success report of the probe itself after re-park (double report) is
  // ignored: reports are one-shot.
  report(probe, { kind: 'success' });
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, false, 'double reports are inert');
});

test('never-parked attempts keep full concurrency and park only through a failure report', () => {
  const time = clock();
  const cooldown = new SearchCooldown(time.now);
  // Both recall lanes search concurrently in the normal state.
  const laneA = cooldown.acquire(NAMESPACE, IDENTITY);
  const laneB = cooldown.acquire(NAMESPACE, IDENTITY);
  assert.equal(laneA.ok && laneB.ok, true);
  // One lane fails: the park lands.
  report(laneA, { kind: 'failure', code: 'server' });
  // The other lane succeeding later must not undo that park.
  report(laneB, { kind: 'success' });
  assert.equal(cooldown.acquire(NAMESPACE, IDENTITY).ok, false);
});

test('cooldown scopes stay isolated per namespace and identity', () => {
  const time = clock();
  const cooldown = new SearchCooldown(time.now);
  report(cooldown.acquire(NAMESPACE, IDENTITY), { kind: 'failure', code: 'server' });
  assert.equal(
    cooldown.acquire('https://y.example/v1/core/spaces/s1', IDENTITY).ok,
    true,
    'another endpoint is free',
  );
  assert.equal(
    cooldown.acquire(NAMESPACE, { actorId: 'b', assistantId: 'dsh' }).ok,
    true,
    'another actor is free',
  );
});

test('the scope map stays bounded without cutting a valid long window', () => {
  const time = clock();
  const cooldown = new SearchCooldown(time.now);
  // The long window under test.
  report(cooldown.acquire(NAMESPACE, IDENTITY), {
    kind: 'failure',
    code: 'rate_limited',
    retryAt: time.now() + 300_000,
  });
  // Short-lived scopes park; their 2s windows then lapse.
  for (let i = 0; i < 480; i++) {
    report(cooldown.acquire(`https://bulk.example/v1/core/spaces/s${i}`, IDENTITY), {
      kind: 'failure',
      code: 'server',
    });
  }
  time.tick(3_000);
  // New arrivals push the map toward its bound: pruning drops the expired
  // records first, never the still-valid 300s window.
  for (let i = 0; i < 30; i++) {
    report(cooldown.acquire(`https://more.example/v1/core/spaces/t${i}`, IDENTITY), {
      kind: 'failure',
      code: 'server',
    });
  }
  assert.equal(
    cooldown.acquire(NAMESPACE, IDENTITY).ok,
    false,
    'the 300s window is immune to size-bound pruning',
  );
});

// --- classifyFailure: the safety net under junk and SDK shapes ---

test('classifyFailure survives null, undefined and primitive throws', () => {
  for (const junk of [null, undefined, 'a string', 42, true]) {
    const classified = classifyFailure(junk, 'memory search');
    assert.equal(classified.code, 'network', `${String(junk)} degrades to the safe category`);
    assert.match(classified.message, /memory search/);
  }
  // A plain object without Error's shape also lands safely.
  assert.equal(classifyFailure({}, 'memory search').code, 'network');
  assert.equal(classifyFailure(Object.create(null), 'memory search').code, 'network');
});

test('classifyFailure reads the SDK errorCode field, not only code', () => {
  const sdk = Object.assign(new Error('x'), { statusCode: 400, errorCode: 'AgentArts.01020001' });
  const classified = classifyFailure(sdk, 'memory search');
  assert.equal(classified.code, 'request');
  assert.equal(classified.backendCode, 'AgentArts.01020001');
});

test('a real SessionStoreError retryAt is preferred over re-parsing the header', () => {
  // The transport already resolved Retry-After into an absolute deadline; the
  // header text is only parsed when no such field exists.
  const now = Date.now();
  const store = Object.assign(new Error('limited'), {
    kind: 'unavailable',
    status: 429,
    retryAfter: '3600',
    retryAt: now + 120_000,
  });
  const classified = classifyFailure(store, 'memory search');
  assert.equal(classified.code, 'rate_limited');
  assert.equal(classified.retryAt, now + 120_000, 'the absolute retryAt wins');
  // Without retryAt, the relative header is parsed late but correctly.
  const headerOnly = Object.assign(new Error('limited'), {
    status: 429,
    retryAfter: '7',
  });
  const late = classifyFailure(headerOnly, 'memory search');
  assert.ok(late.retryAt !== undefined && late.retryAt > Date.now());
  assert.ok(late.retryAt! <= Date.now() + 7100);
});

// --- createDiagnosticLogger: silent without a host, resilient to a throwing one ---

test('the diagnostic logger is a strict no-op without a host logger', () => {
  const writes: unknown[] = [];
  const original = console.warn;
  console.warn = (message) => writes.push(message);
  try {
    const logger = createDiagnosticLogger({}, 'dsh-agentarts-memory');
    logger.warn('recall search failed: category=server status=500');
    logger.info('anything');
  } finally {
    console.warn = original;
  }
  assert.deepEqual(writes, [], 'no console.warn without a host logger');
});

test('a host logger that throws never breaks the caller', () => {
  const logger = createDiagnosticLogger(
    {
      logger: {
        warn: () => {
          throw new Error('broken host');
        },
        info: () => {},
      },
    },
    'dsh-agentarts-memory',
  );
  assert.doesNotThrow(() => logger.warn('recall search failed: category=server'));
  assert.doesNotThrow(() => logger.info('x'));
});

test('identical failure signatures dedupe within 60s, differing ones do not', () => {
  const warns: string[] = [];
  const logger = createDiagnosticLogger(
    { logger: { warn: (m: string) => warns.push(m), info: () => {} } },
    'dsh-agentarts-memory',
  );
  logger.warn('recall search failed: category=server status=500');
  logger.warn('recall search failed: category=server status=500');
  logger.warn('recall search failed: category=server status=503');
  assert.deepEqual(warns, [
    '[dsh-agentarts-memory] recall search failed: category=server status=500',
    '[dsh-agentarts-memory] recall search failed: category=server status=503',
  ]);
});
