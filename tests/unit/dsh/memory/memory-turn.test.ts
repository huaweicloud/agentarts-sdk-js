/**
 * The client memory-turn projection: durable AgentArts reference events
 * become the immutable PresentedMemory rows a Chat presentation renders.
 *
 * Three lanes, matching the projection's contract:
 * - projection: current builds (refs with `presentation.contentOffset`) and
 *   older builds (header-only refs, stripped by the anchored plugin-owned
 *   shapes) both project; tool results project beside their normal Tool row.
 * - legacy: refs without positions, refs on replaced (non-append) events, and
 *   nested `tool/ptc-dispatch` payloads never project and never claim the
 *   event — the generic row keeps rendering.
 * - malformed: untrusted reference payloads are ignored entry by entry; one
 *   bad ref never blanks the row beside it. A mixed valid/malformed recall
 *   message still claims (its valid refs reach the footer) but NOT
 *   exclusively — the generic row keeps rendering, so the transcript never
 *   loses a row it cannot fully rebuild. A fully malformed event stays
 *   unclaimed.
 */

import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  MEMORY_REFERENCE_KIND,
  memoryTurnDefinition,
  mergeTurnMemories,
  type MemoryTurnClaim,
  type MemoryTurnContext,
  type MemoryTurnEvent,
  type MemoryTurnMatch,
  type MemoryTurnState,
} from '../../../../packages/dsh-agentarts-memory/src/client/memory-turn.js';
import type { PresentedMemory } from '../../../../packages/dsh-agentarts-memory/src/shared/memory-presentation.js';

/** Fixture-quality hit render, matching the server's `renderMemory`. */
const renderFragment = (content: string, strategyType: string, score?: number): string =>
  score === undefined
    ? `- (${strategyType}) ${content}`
    : `- [${score.toFixed(2)}] (${strategyType}) ${content}`;

/** Build the current-build ref shape: positioned, with presentation metadata. */
function currentRef(
  blockText: string,
  content: string,
  strategyType: string,
  fragment: string,
  extra: Partial<Record<'createdAt' | 'updatedAt', number>> = {},
): Record<string, unknown> {
  const start = blockText.indexOf(fragment);
  assert.ok(start >= 0, 'fixture fragment must appear in the block text');
  return {
    id: '',
    version: '',
    contentDigest: '',
    block: 0,
    start,
    end: start + fragment.length,
    presentation: {
      contentOffset: fragment.length - content.length,
      ...(strategyType !== '' && { strategyType }),
      ...extra,
    },
  };
}

/** A recall `user/message` event carrying the given refs and block text. */
const recallEvent = (id: string, refs: unknown, text: string): MemoryTurnEvent => ({
  type: 'user/message',
  seq: 3,
  time: 1003,
  surfaceOp: 'append',
  data: {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'agentarts-memory',
      form: 'recall',
      ...(refs !== undefined && { memories: refs }),
    },
  },
});

/** A `tool/result` event carrying the given refs, content, and error flag. */
const toolEvent = (
  callId: string,
  refs: unknown,
  text: string,
  isError = false,
): MemoryTurnEvent => ({
  type: 'tool/result',
  seq: 7,
  time: 1007,
  surfaceOp: 'append',
  data: {
    turn: 1,
    step: 1,
    meta: { agentartsMemory: { memories: refs } },
    message: {
      id: 'm',
      role: 'tool',
      toolCallId: callId,
      source: { kind: 'tool', callId },
      content: [{ type: 'text', text }],
      ...(isError && { isError: true }),
    },
  },
});

/** A start-match with a resolved step Location, as the engine hands one over. */
const matchOf = (
  event: MemoryTurnEvent,
  location: MemoryTurnMatch['location'] = { kind: 'turn' },
): MemoryTurnMatch & { readonly role: 'start' } => ({ event, role: 'start', location });

/** Run one event through match + start, the projection's read path. */
function startOf(event: MemoryTurnEvent): {
  claim: MemoryTurnClaim | null;
  state: MemoryTurnState | undefined;
} {
  const table = memoryTurnDefinition.match;
  const handler = table[event.type as keyof typeof table];
  const claim = handler === undefined ? null : handler.call(memoryTurnDefinition, event);
  const state = claim === null ? undefined : memoryTurnDefinition.start(
    {
      key: 'k',
      kind: memoryTurnDefinition.kind,
      id: claim.id,
      matches: [],
    } as MemoryTurnContext,
    matchOf(event),
  );
  return { claim, state: state as MemoryTurnState | undefined };
}

const LOCATION = { kind: 'turn' } as const;

test('current-build recall refs project bodies, strategy, and epoch times, and claim the message', () => {
  const content = '多行正文😀\n第二行';
  const fragment = renderFragment(content, 'procedural', 0.92);
  const text = `[AgentArts memory] header\n${fragment}`;
  const ref = currentRef(text, content, 'procedural', fragment, {
    createdAt: 1790000000000,
    updatedAt: 1790000001000,
  });
  const { claim, state } = startOf(recallEvent('rm1', [ref], text));
  assert.equal(claim?.id, 'user:rm1', 'the recall claim id carries the user prefix');
  assert.ok(claim?.exclusive === true, 'a valid recall message claims the chat target');
  assert.ok(state);
  assert.equal(state.memories.length, 1);
  const memory = state.memories[0]!;
  assert.equal(memory.content, content);
  assert.equal(memory.strategyType, 'procedural');
  assert.equal(memory.createdAt, 1790000000000);
  assert.equal(memory.updatedAt, 1790000001000);
  assert.ok(Object.isFrozen(memory), 'each projected row is frozen');
  assert.ok(Object.isFrozen(state.memories), 'the projected list is frozen');
  // Rebuilding the presentation body is exactly the fragment's content slice.
  const block = (recallEvent('rm1', [ref], text).data as { content: { text: string }[] })
    .content[0]!;
  assert.equal(block.text.slice(block.text.indexOf(content)), content);
});

test('legacy header-only refs strip the anchored rendered headers only', () => {
  const content = '用户偏好中文回复';
  const scored = renderFragment(content, 'user_preference', 0.75);
  const plain = renderFragment('另一条记忆', 'semantic');
  const text = `header\n${scored}\n${plain}`;
  const legacyRef = (
    fragment: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id: '',
    version: '',
    contentDigest: '',
    block: 0,
    start: text.indexOf(fragment),
    end: text.indexOf(fragment) + fragment.length,
    ...extra,
  });
  const { claim, state } = startOf(recallEvent('rm2', [legacyRef(scored), legacyRef(plain)], text));
  assert.ok(claim?.exclusive === true);
  assert.deepEqual(
    state!.memories.map((m) => [m.content, m.strategyType]),
    [
      ['用户偏好中文回复', 'user_preference'],
      ['另一条记忆', 'semantic'],
    ],
  );
});

test('tool results project beside their row, without claiming the chat target', () => {
  const content = '工具返回的记忆';
  const fragment = renderFragment(content, 'semantic', 0.81);
  const text = `1 matching memory is already in the current context.\n${fragment}`;
  const ref = {
    id: 'r1',
    version: '2026-12-26T00:00:00.000001Z',
    contentDigest: 'digest-r1',
    block: 0,
    start: text.indexOf(fragment),
    end: text.indexOf(fragment) + fragment.length,
  };
  const { claim, state } = startOf(toolEvent('c1', [ref], text));
  assert.equal(claim?.id, 'tool:c1', 'the tool claim id carries the tool prefix');
  // A coincident wire id (same message id and call id) can never merge Contexts.
  assert.notEqual(claim?.id, startOf(recallEvent('c1', [ref], text)).claim?.id);
  assert.notEqual(claim?.exclusive, true, 'the tool result never claims: its Tool row stays');
  assert.deepEqual(
    state!.memories.map((m) => [m.content, m.strategyType, m.key]),
    [
      [
        '工具返回的记忆',
        'semantic',
        JSON.stringify(['id:r1', '2026-12-26T00:00:00.000001Z', 'digest-r1']),
      ],
    ],
  );
});

test('mergeTurnMemories keeps first appearance and one row per identity and version', () => {
  const rows = (key: string, content: string, strategyType = 'semantic'): PresentedMemory => ({
    key,
    content,
    strategyType,
  });
  const a = rows('["id:a","",1]', 'first');
  const aV2 = rows('["id:a","v2",1]', 'same record, new version');
  const aAgain = rows('["id:a","",1]', 'first');
  const text = rows('["text:t","",1]', 'id-less body');
  const merged = mergeTurnMemories([[a, aV2], undefined, [aAgain, text]]);
  assert.deepEqual(merged, [a, aV2, text]);
  // Identity-stable empty: a turn with nothing projects the frozen empty.
  assert.equal(mergeTurnMemories([]), mergeTurnMemories([[], undefined]));
  assert.ok(Object.isFrozen(merged));
});

test('refs with no positions, non-append events, and ptc-dispatch payloads never claim', () => {
  const body = 'unpositioned';
  const event = recallEvent('rm3', [{ id: 'u', version: '' }], body);
  const table = memoryTurnDefinition.match;
  // The recall message has refs, but none carry positions: unclaimed, so the
  // generic message row keeps rendering its text.
  assert.equal(table['user/message']!.call(memoryTurnDefinition, event), null);
  // A replaced (non-append) surface copy is model-only, never transcript.
  const replaced = {
    ...event,
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
  } as MemoryTurnEvent;
  assert.equal(
    memoryTurnDefinition.match['user/message']!.call(memoryTurnDefinition, replaced),
    null,
  );
  // Nested PTC search payloads are log-only: no durable root content proves
  // them, and the matcher is never even routed the event type.
  const ptc = {
    type: 'tool/ptc-dispatch',
    seq: 9,
    time: 1009,
    data: { meta: { agentartsMemory: { memories: [{ block: 0, start: 0, end: 1 }] } } },
  } as MemoryTurnEvent;
  const handler = (memoryTurnDefinition.match as Record<string, unknown>)[ptc.type];
  assert.equal(handler, undefined, 'the indexed match table routes no ptc event');
  // An error tool result with valid refs stays unclaimed too.
  const content = '失败结果中的记忆';
  const fragment = renderFragment(content, 'semantic', 0.9);
  const ref = currentRef(fragment, content, 'semantic', fragment);
  assert.equal(
    memoryTurnDefinition.match['tool/result']!.call(
      memoryTurnDefinition,
      toolEvent('c2', [ref], fragment, true),
    ),
    null,
  );
});

test('malformed references are ignored entry by entry; nothing else is parsed or stripped', () => {
  const goodContent = '好的记忆';
  const goodFragment = renderFragment(goodContent, 'semantic', 0.9);
  const foreign = '外部文本，没有插件头';
  const text = `${goodFragment}\n${foreign}`;
  const good = currentRef(text, goodContent, 'semantic', goodFragment);
  const malformed: unknown[] = [
    'not a ref',
    null,
    { block: 'zero', start: 0, end: 4 },
    { block: 0, start: -1, end: 4 },
    { block: 0, start: 3, end: 3 },
    { block: 0, start: 2, end: text.length + 100 },
    { block: 0, start: text.indexOf(foreign), end: text.indexOf(foreign) + foreign.length },
    // A truncated range over the good fragment: the contentOffset slice is
    // whitespace-free and the fragment has no anchored header, so this
    // ref is unprovable and must not project a garbage row.
    { ...good, start: Number(good.start), end: Number(good.start) + 3 },
  ];
  const { claim, state } = startOf(
    recallEvent('rm4', [malformed[0], good, ...malformed.slice(1)], text),
  );
  assert.ok(claim, 'one good ref is enough to claim the message for the footer');
  assert.notEqual(claim?.exclusive, true, 'a mixed valid/malformed list never claims exclusively');
  // Exactly the good row survived; the foreign body was never parsed as one.
  assert.deepEqual(
    state!.memories.map((m) => m.content),
    [goodContent],
  );
  // A fully malformed list leaves the event unclaimed.
  assert.equal(
    memoryTurnDefinition.match['user/message']!.call(
      memoryTurnDefinition,
      recallEvent('rm5', malformed, text),
    ),
    null,
  );
  // Non-text blocks and a missing content array project nothing.
  const noBlocks = {
    type: 'user/message',
    seq: 4,
    time: 1004,
    surfaceOp: 'append',
    data: { id: 'rm6', source: { kind: 'agentarts-memory', form: 'recall', memories: [good] } },
  } as MemoryTurnEvent;
  assert.equal(
    memoryTurnDefinition.match['user/message']!.call(memoryTurnDefinition, noBlocks),
    null,
  );
});

test('buildViewNode reuses the projected array identity and stays hidden with no groupTree', () => {
  const content = '构建视图';
  const fragment = renderFragment(content, 'semantic', 0.9);
  const text = `header\n${fragment}`;
  const ref = currentRef(text, content, 'semantic', fragment);
  const event = recallEvent('rm7', [ref], text);
  const state = memoryTurnDefinition.start(
    { key: 'ctx-1', kind: memoryTurnDefinition.kind, id: 'rm7', matches: [] } as MemoryTurnContext,
    matchOf(event, LOCATION),
  );
  const context = {
    key: 'ctx-1',
    kind: memoryTurnDefinition.kind,
    id: 'rm7',
    matches: [matchOf(event, LOCATION)],
    start: matchOf(event, LOCATION),
    state,
  } as MemoryTurnContext;
  const node = memoryTurnDefinition.buildViewNode!(context);
  assert.ok(node);
  assert.equal(node.kind, MEMORY_REFERENCE_KIND);
  assert.equal(node.target, 'chat');
  assert.equal(node.visibility, 'hidden');
  assert.equal('groupTree' in node, false, 'no group-tree position: not a rendered row');
  assert.equal(node.anchorSeq, event.seq);
  assert.equal(node.location, LOCATION, 'the engine-resolved Location, not a payload turn');
  assert.equal(node.data, state.memories, 'assembly reuses the exact projected array identity');
  // An empty projection publishes no Node at all.
  assert.equal(
    memoryTurnDefinition.buildViewNode!({ ...context, state: { anchorSeq: 1, memories: [] } }),
    null,
  );
  // Update is identity-stable: later matches never re-project the state.
  const later = matchOf(event, LOCATION);
  assert.equal(memoryTurnDefinition.update({ ...context, state } as never, later), state);
});
