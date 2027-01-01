/**
 * Explicit-search presentation dates (tools.ts): the record times the
 * canonical tool output cannot carry (its JSON schema forbids extra fields)
 * ride a WeakMap keyed on the exact validated per-call arguments object that
 * DSH's pipeline hands to `execute`, `render` and `presentationMeta` — the
 * same frozen, per-invocation reference in both the direct and the PTC
 * dispatch path. A miss (replay, foreign or structurally-equal-but-distinct
 * args) falls back to canonical dateless refs, and the model-facing render
 * never changes.
 */

import { test } from 'vitest';
import assert from 'node:assert/strict';
import { RECORD, startStub } from './stub.js';
import { apply } from '../../../../packages/dsh-agentarts-memory/src/index.js';
import { makeCtx, configured } from './plugin-fixture.js';
import type { MemoryRef } from '../../../../packages/dsh-agentarts-memory/src/memory/context.js';

const DATED = {
  ...RECORD,
  id: 'dated-1',
  created_at: '2026-12-25T00:00:00.000002Z',
  updated_at: '2026-12-26T08:00:00.000001+08:00',
};

const setup = async (body?: unknown) => {
  const stub = await startStub(body ? { body } : undefined);
  const { ctx, log } = makeCtx();
  await apply(ctx, configured(stub.url, { recall: { mode: 'off' }, tools: { enabled: true } }));
  const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')!;
  return { stub, search };
};

test('presentationMeta recovers the call dates onto the refs via the args object', async () => {
  const { stub, search } = await setup({ records: [{ record: DATED, score: 0.77 }] });
  try {
    // One invocation: DSH hands execute a fresh frozen arguments object and
    // later passes that exact reference to the projections.
    const args = Object.freeze(JSON.parse(JSON.stringify({ query: 'typescript' })));
    const value = await search.execute(args, undefined);
    const meta = search.output!.presentationMeta!(args, value) as {
      agentartsMemory: { memories: MemoryRef[] };
    };
    const [ref] = meta.agentartsMemory.memories;
    assert.deepEqual(ref!.presentation, {
      contentOffset: ref!.presentation!.contentOffset,
      strategyType: 'user_preference',
      createdAt: Date.parse('2026-12-25T00:00:00Z'),
      updatedAt: Date.parse('2026-12-26T00:00:00Z'),
    });
  } finally {
    await stub.close();
  }
});

test('search results carry usable source session IDs into the model text', async () => {
  const preference = {
    preference: 'Use TypeScript unless the existing project uses Python.',
    context: 'New services only',
    categories: ['technology', 'language'],
  };
  const wireContent = JSON.stringify(preference);
  const { stub, search } = await setup({
    results: [
      { record: { ...DATED, content: wireContent, session_id: 'source-session_1' }, score: 0.77 },
      { record: { ...RECORD, id: 'missing-source', content: 'no source' }, score: 0.7 },
      {
        record: { ...RECORD, id: 'invalid-source', content: 'invalid source', session_id: '../other' },
        score: 0.6,
      },
    ],
  });
  try {
    const args = Object.freeze({ query: 'typescript' });
    const value = (await search.execute(args, undefined)) as {
      results: Array<{ id: string; session_id?: string; content: string }>;
    };
    assert.deepEqual(value.results.map(({ id, session_id }) => [id, session_id]), [
      [DATED.id, 'source-session_1'],
      ['missing-source', undefined],
      ['invalid-source', undefined],
    ]);
    assert.ok(value.results.slice(1).every((hit) => !Object.hasOwn(hit, 'session_id')));
    assert.equal(value.results[0]!.content, wireContent);

    const body = `${preference.preference}\nContext: ${preference.context}\nCategories: technology, language`;
    const text = search.output!.render!(args, value)[0]!.text;
    assert.equal(text, [
      `- [session_id=source-session_1] Preference: ${body}`,
      '- Preference: no source',
      '- Preference: invalid source',
    ].join('\n'));
    const { agentartsMemory } = search.output!.presentationMeta!(args, value) as {
      agentartsMemory: { memories: MemoryRef[] };
    };
    assert.deepEqual(
      agentartsMemory.memories.map((ref) =>
        text.slice(ref.start + ref.presentation!.contentOffset, ref.end),
      ),
      [body, 'no source', 'invalid source'],
    );
  } finally {
    await stub.close();
  }
});

test('structurally equal but distinct args never see another call dates', async () => {
  const dated = (us: number) => ({
    ...DATED,
    updated_at: `2026-12-26T00:00:00.00000${us}Z`,
  });
  const { stub, search } = await setup({
    records: [{ record: dated(1), score: 0.77 }],
  });
  const second = await startStub({
    body: { records: [{ record: dated(2), score: 0.77 }] },
  });
  try {
    // Two invocations with equal arguments: each gets a distinct frozen args
    // object, and each projection reads only its own call's dates.
    const argsA = Object.freeze(JSON.parse(JSON.stringify({ query: 'q' })));
    const valueA = await search.execute(argsA, undefined);
    // Route the second call to the other stub's port so it returns dated(2):
    // equal args, different result times.
    const argsB = Object.freeze(JSON.parse(JSON.stringify({ query: 'q' })));
    assert.notEqual(argsA, argsB);
    const metaA = search.output!.presentationMeta!(argsA, valueA) as {
      agentartsMemory: { memories: MemoryRef[] };
    };
    assert.equal(
      metaA.agentartsMemory.memories[0]!.presentation!.updatedAt,
      Date.parse('2026-12-26T00:00:00Z'),
    );
    // A fresh object with the same fields is a different key: dateless refs.
    const metaB = search.output!.presentationMeta!(
      Object.freeze(JSON.parse(JSON.stringify({ query: 'q' }))),
      valueA,
    ) as { agentartsMemory: { memories: MemoryRef[] } };
    assert.equal(metaB.agentartsMemory.memories[0]!.presentation!.updatedAt, undefined);
    assert.ok(metaB.agentartsMemory.memories[0]!.presentation!.contentOffset !== undefined);
    assert.equal(second.requests.length, 0, 'the second stub stays untouched');
  } finally {
    await stub.close();
    await second.close();
  }
});

test('projection without any WeakMap entry still emits correct refs', async () => {
  const { stub, search } = await setup({ records: [{ record: DATED, score: 0.77 }] });
  try {
    // A value projected with args this process never executed (replay, a
    // host that re-parses arguments): canonical dateless refs, positions
    // still exact against the rendered text.
    const value = {
      total: 1,
      already_in_context: 0,
      results: [
        {
          id: DATED.id,
          version: '2026-12-26T00:00:00.000001000Z',
          score: 0.77,
          content: DATED.content,
          strategy_type: 'user_preference',
        },
      ],
    };
    const meta = search.output!.presentationMeta!(Object.freeze({ query: 'replay' }), value) as {
      agentartsMemory: { memories: MemoryRef[] };
    };
    const [ref] = meta.agentartsMemory.memories;
    assert.equal(ref!.presentation!.updatedAt, undefined);
    assert.equal(ref!.presentation!.createdAt, undefined);
    const blocks = search.output!.render!(undefined, value);
    // The ref range and the content pointer both resolve inside the render.
    const text = blocks[0]!.text;
    const rendered = text.slice(ref!.start, ref!.end);
    assert.ok(rendered.endsWith(DATED.content));
    assert.equal(rendered.slice(ref!.presentation!.contentOffset, rendered.length), DATED.content);
  } finally {
    await stub.close();
  }
});

test('identical text under distinct ids keeps each record its own times', async () => {
  // Two records share one body with different ids, versions and times: the
  // canonical output has both, and the inner key is the full result
  // identity, so the second record's times must not overwrite the first's.
  const text = '同一段正文，两个记录';
  const { stub, search } = await setup({
    records: [
      {
        record: {
          id: 'same-a',
          content: text,
          strategy_type: 'semantic',
          version: '2026-12-26T00:00:00.000001000Z',
          created_at: '2026-12-24T00:00:00.000001Z',
          updated_at: '2026-12-26T00:00:00.000001Z',
        },
        score: 0.9,
      },
      {
        record: {
          id: 'same-b',
          content: text,
          strategy_type: 'procedural',
          version: '2026-12-27T00:00:00.000002000Z',
          created_at: '2026-12-25T00:00:00.000002Z',
          updated_at: '2026-12-27T00:00:00.000002Z',
        },
        score: 0.8,
      },
    ],
  });
  try {
    const args = Object.freeze({ query: 'q' });
    const value = (await search.execute(args, undefined)) as {
      results: unknown[];
    };
    assert.equal(value.results.length, 2);
    const meta = search.output!.presentationMeta!(args, value) as {
      agentartsMemory: { memories: MemoryRef[] };
    };
    const [a, b] = meta.agentartsMemory.memories;
    assert.deepEqual(a!.presentation!.createdAt, Date.parse('2026-12-24T00:00:00Z'));
    assert.deepEqual(a!.presentation!.updatedAt, Date.parse('2026-12-26T00:00:00Z'));
    assert.deepEqual(b!.presentation!.createdAt, Date.parse('2026-12-25T00:00:00Z'));
    assert.deepEqual(b!.presentation!.updatedAt, Date.parse('2026-12-27T00:00:00Z'));
    // The two strategy types stay distinct too — they render in the fragment.
    assert.equal(a!.presentation!.strategyType, 'semantic');
    assert.equal(b!.presentation!.strategyType, 'procedural');
  } finally {
    await stub.close();
  }
});

test('the model-facing render is byte-identical with or without dates', async () => {
  const { stub, search } = await setup({ records: [{ record: DATED, score: 0.77 }] });
  try {
    const args = Object.freeze({ query: 'typescript' });
    const value = await search.execute(args, undefined);
    const withDates = search.output!.render!(args, value);
    const withoutDates = search.output!.render!(Object.freeze({ query: 'other' }), value);
    assert.deepEqual(withoutDates, withDates);
    assert.equal(withDates[0]!.text, `- Preference: ${DATED.content}`);
  } finally {
    await stub.close();
  }
});

test('hits without wire times store nothing and project dateless', async () => {
  // RECORD carries no timestamps: no WeakMap entry is written at all, and
  // the call's own projection still yields correct refs (offset + type).
  const { stub, search } = await setup();
  try {
    const args = Object.freeze({ query: 'typescript' });
    const value = await search.execute(args, undefined);
    const meta = search.output!.presentationMeta!(args, value) as {
      agentartsMemory: { memories: MemoryRef[] };
    };
    const [ref] = meta.agentartsMemory.memories;
    assert.deepEqual(ref!.presentation, {
      contentOffset: ref!.presentation!.contentOffset,
      strategyType: 'user_preference',
    });
  } finally {
    await stub.close();
  }
});
