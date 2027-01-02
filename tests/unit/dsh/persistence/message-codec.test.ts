import { test } from 'vitest';
import assert from 'node:assert/strict';

import {
  createDshCodec,
  dshCodec,
  type DshEvent,
  type DecodedEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import type { MessageRow } from '../../../../packages/dsh-agentarts-memory/src/shared/message-parts.js';

// Guards for the encoding rules documented in CODEC.md. Every test pins the
// wire shape of a Message row, so changes to the mapping surface here first.

const CHAR_LIMIT = 100000;
const PART_LIMIT = 10;

// Test fixtures build the payload shape directly; the codec only reads it.
const event = (
  type: string,
  seq: number,
  data: unknown,
  extra: Record<string, unknown> = {},
): DshEvent =>
  ({ type, payload: { type, seq, time: 2000, surfaceOp: 'append', ...extra, data } }) as DshEvent;
const userEvent = (seq: number, content: unknown, source: unknown = { kind: 'user' }): DshEvent =>
  event('user/message', seq, { source, content });
const assistantEvent = (
  seq: number,
  content: unknown,
  data: Record<string, unknown> = {},
): DshEvent => event('assistant/message', seq, { message: { content }, ...data });
const toolCallEvent = (seq: number, callId: string, name: string, args: unknown): DshEvent =>
  event('tool/call', seq, { callId, name, arguments: args });
const toolResultEvent = (seq: number, toolCallId: string, text: string): DshEvent =>
  event('tool/result', seq, { message: { content: [{ type: 'text', text }], toolCallId } });

function encoded(
  input: DshEvent,
  offset: number = input.payload.seq,
): { row: MessageRow; record: DshEvent } {
  const record = structuredClone(input);
  const row = dshCodec.encodeMessage(record, offset);
  return { row, record };
}
function roundTrip(
  input: DshEvent,
  rowSeq: number = input.payload.seq + 1,
): { row: MessageRow; decoded: DecodedEvent; record: DshEvent } {
  const { row, record } = encoded(input);
  const decoded = dshCodec.decodeMessage({ ...row, seq: rowSeq } as MessageRow & { seq: number });
  return { row, decoded, record };
}
const meta = (row: MessageRow) => JSON.parse(row.meta).harness;

test('round-trips every wire identity and restores the exact payload', () => {
  const { row, decoded, record } = roundTrip(userEvent(0, [{ type: 'text', text: '你好' }]));
  assert.equal(row.id, 'hmsg-0');
  assert.equal(meta(row).codec, 'dsh/v1');
  assert.equal(meta(row).type, 'user/message');
  assert.equal(row.skip_extract, true);
  assert.deepEqual(Object.keys(decoded), ['id', 'seq', 'type', 'timestamp', 'payload']);
  assert.equal(decoded.id, 'dsh:0');
  assert.equal(decoded.seq, 0);
  assert.equal(decoded.type, 'user/message');
  assert.equal(decoded.timestamp, new Date(2000).toISOString());
  assert.deepEqual(decoded.payload, record.payload);
});

test('projected rows map content to native parts plus a trailing data part', () => {
  const { row, decoded } = roundTrip(userEvent(1, [{ type: 'text', text: '你好' }]));
  assert.equal(meta(row).encoding, 'projected');
  assert.deepEqual(
    row.parts.map((part) => part.type),
    ['text', 'data'],
  );
  assert.equal((row.parts[0] as { text: string }).text, '你好');
  const data = JSON.parse((row.parts.at(-1) as { data: { content: string } }).data.content);
  assert.equal(data.layout, 'dsh.user.content');
  assert.equal(data.rest.data.content[0].type, 'text');
  assert.ok(
    !('text' in data.rest.data.content[0]),
    'projected text must not be duplicated in rest',
  );
  assert.deepEqual(decoded.payload.data.content, [{ type: 'text', text: '你好' }]);
});

test('projects each content shape to its documented layout', () => {
  const layouts: Array<[DshEvent, string, string]> = [
    [userEvent(1, [{ type: 'text', text: 'u' }]), 'dsh.user.content', 'user'],
    [assistantEvent(2, [{ type: 'text', text: 'a' }]), 'dsh.message.content', 'assistant'],
    [toolCallEvent(3, 'call_1', 'getWeather', '{"city":"北京"}'), 'dsh.tool.call', 'tool'],
    [toolResultEvent(4, 'call_1', 'done'), 'dsh.tool.result', 'tool'],
  ];
  for (const [input, layout, role] of layouts) {
    const { row, decoded } = roundTrip(input);
    assert.equal(meta(row).encoding, 'projected');
    assert.equal(row.role, role);
    assert.equal(
      JSON.parse((row.parts.at(-1) as { data: { content: string } }).data.content).layout,
      layout,
    );
    assert.deepEqual(decoded.payload, input.payload, layout);
  }
});

test('maps tool-call and tool-result fields to native part fields', () => {
  const { row } = roundTrip(
    assistantEvent(1, [
      { type: 'text', text: '调用工具' },
      { type: 'tool-call', id: 'c1', name: 'run', arguments: '{"x":1}' },
      { type: 'tool-call', id: 'c2', name: 'run2', arguments: '{}' },
    ]),
  );
  assert.deepEqual(row.parts.slice(0, 3), [
    { type: 'text', text: '调用工具' },
    { type: 'tool_call', tool_call: { id: 'c1', name: 'run', arguments: '{"x":1}' } },
    { type: 'tool_call', tool_call: { id: 'c2', name: 'run2', arguments: '{}' } },
  ]);
  const result = roundTrip(toolResultEvent(2, 'c1', '结果'));
  assert.deepEqual(result.row.parts[0], {
    type: 'tool_result',
    tool_result: { tool_call_id: 'c1', content: '结果' },
  });
  assert.ok(
    !(
      'toolCallId' in
      JSON.parse((result.row.parts.at(-1) as { data: { content: string } }).data.content).rest.data
        .message
    ),
  );
});

test('raw rows carry the full payload and system events round-trip', () => {
  const seed = event('session/end-seed', 0, { inherited: true });
  const { row, decoded } = roundTrip(seed);
  assert.equal(meta(row).encoding, 'raw');
  assert.equal(row.role, 'system');
  assert.equal(row.parts.length, 1);
  assert.equal(row.parts[0].type, 'data');
  assert.equal((row.parts[0] as { data: { kind: string } }).data.kind, 'custom');
  assert.equal(
    (row.parts[0] as { data: { content: string } }).data.content,
    JSON.stringify(seed.payload),
  );
  assert.deepEqual(decoded.payload, seed.payload);
});

test('falls back to raw when projection is impossible', () => {
  const cases = [
    userEvent(1, [{ type: 'text', text: 'b'.repeat(CHAR_LIMIT + 1) }]),
    userEvent(2, [{ type: 'reasoning', text: '推理' }]),
    userEvent(3, [{ type: 'text', text: '含\0' }]),
    userEvent(4, [{ type: 'text', text: '孤立\uD800' }]),
    userEvent(5, []),
    assistantEvent(6, [
      { type: 'text', text: 'a' },
      { type: 'unknown', x: 1 },
    ]),
    assistantEvent(7, [{ type: 'tool-call', id: 'bad.id', name: 'run', arguments: '{}' }]),
    assistantEvent(8, [{ type: 'tool-call', id: 'c1', name: 'x'.repeat(65), arguments: '{}' }]),
    assistantEvent(9, [
      { type: 'tool-call', id: 'c1', name: 'run', arguments: 'a'.repeat(CHAR_LIMIT + 1) },
    ]),
    assistantEvent(10, [{ type: 'tool-call', id: 'c1', name: 'run', arguments: { a: 1 } }]),
    toolCallEvent(11, 'c1', 'run', 'y'.repeat(600000)),
    toolResultEvent(12, 'bad.id', 'done'),
    toolResultEvent(13, 'c1', 'x'.repeat(CHAR_LIMIT + 1)),
  ];
  for (const input of cases) {
    const { row, decoded } = roundTrip(input);
    assert.equal(meta(row).encoding, 'raw', JSON.stringify(input.payload.data).slice(0, 60));
    assert.equal(row.parts[0].type, 'data');
    assert.deepEqual(decoded.payload, input.payload);
  }
});

test('dialogue visibility requires projected non-tool text under append', () => {
  const dialogue = roundTrip(userEvent(1, [{ type: 'text', text: '你好' }]));
  assert.equal(meta(dialogue.row).visibility, 'dialogue');
  const runtime = [
    userEvent(2, [{ type: 'text', text: '你好' }], { kind: 'system' }),
    {
      ...userEvent(3, [{ type: 'text', text: '你好' }]),
      payload: { ...userEvent(3, [{ type: 'text', text: '你好' }]).payload, surfaceOp: 'replace' },
    } as DshEvent,
    assistantEvent(4, [{ type: 'text', text: '你好' }], { interrupted: true }),
    assistantEvent(5, [{ type: 'text', text: '   ' }]),
    toolResultEvent(6, 'c1', '结果'),
  ];
  for (const input of runtime) {
    const { row } = roundTrip(input);
    assert.equal(meta(row).visibility, 'runtime', input.type);
  }
});

test('data parts chunk at the character limit without splitting surrogate pairs', () => {
  const text = 'a'.repeat(CHAR_LIMIT - 1) + '😀'.repeat(2);
  const { row, decoded } = roundTrip(userEvent(1, [{ type: 'text', text }]));
  assert.ok(row.parts.length > 1, 'oversized content must be chunked');
  for (const part of row.parts) {
    if (part.type === 'data') {
      assert.ok(part.data.content.length <= CHAR_LIMIT);
      const last = part.data.content.at(-1)!;
      assert.ok(
        last.codePointAt(0)! < 0x10000 || last.codePointAt(0)! >= 0x10000,
        'chunk must end on a code point boundary',
      );
    }
  }
  assert.equal((decoded.payload.data.content as Array<{ text: string }>)[0].text, text);
});

test('projected rows stay within the part limit or fall back to raw', () => {
  const manyTexts = Array.from({ length: PART_LIMIT }, (_, i) => ({
    type: 'text',
    text: String(i),
  }));
  const within = roundTrip(userEvent(1, manyTexts));
  assert.equal(meta(within.row).encoding, 'raw', 'ten parts plus a data part exceed the limit');
  const projected = roundTrip(userEvent(2, manyTexts.slice(0, 9)));
  assert.equal(meta(projected.row).encoding, 'projected');
});

test('decode rejects invalid rows', () => {
  const { row } = encoded(userEvent(1, [{ type: 'text', text: '你好' }]));
  const wire = (seq: number): MessageRow & { seq: number } =>
    ({ ...row, seq }) as MessageRow & { seq: number };
  const rejects = (
    label: string,
    mutate: (copy: MessageRow & { seq: number }) => void,
    message = /Invalid/,
  ) => {
    const copy = structuredClone(wire(2));
    mutate(copy);
    assert.throws(() => dshCodec.decodeMessage(copy), { message }, label);
  };
  rejects('wrong codec', (copy) => {
    copy.meta = JSON.stringify({ ...meta(copy), codec: 'other/v1' });
  });
  rejects('id mismatch', (copy) => {
    copy.id = 'hmsg-99';
  });
  rejects('identity mismatch', (copy) => {
    copy.seq = 3;
  });
  rejects('data part before projection', (copy) => {
    copy.parts = copy.parts.slice().reverse();
  });
  rejects('projection on a raw row', (copy) => {
    copy.meta = JSON.stringify({ ...meta(copy), encoding: 'raw' });
  });
  rejects(
    'unknown layout',
    (copy) => {
      const data = JSON.parse((copy.parts.at(-1) as { data: { content: string } }).data.content);
      data.layout = 'dsh.unknown';
      (copy.parts.at(-1) as { data: { content: string } }).data.content = JSON.stringify(data);
    },
    /Unsupported message layout/,
  );
  rejects('non-data part in the tail', (copy) => {
    copy.parts.push({ type: 'text', text: 'x' });
  });
  rejects('corrupt JSON in the data part', (copy) => {
    (copy.parts.at(-1) as { data: { content: string } }).data.content = '{';
  });
  assert.throws(() => dshCodec.decodeMessage(wire(0)), { message: /Invalid/ }, 'zero seq');
  assert.throws(
    () =>
      dshCodec.decodeMessage({ ...wire(2), parts: 'nope' } as unknown as MessageRow & {
        seq: number;
      }),
    { message: /Invalid/ },
    'parts not an array',
  );
});

test('encode rejects invalid offsets and oversized raw payloads', () => {
  assert.throws(() => dshCodec.encodeMessage(userEvent(0, [{ type: 'text', text: 'x' }]), -1), {
    message: /Invalid message position/,
  });
  assert.throws(() => dshCodec.encodeMessage(userEvent(0, [{ type: 'text', text: 'x' }]), 1.5), {
    message: /Invalid message position/,
  });
  assert.throws(
    () =>
      dshCodec.encodeMessage(
        event('system/other', 0, { blob: 'z'.repeat(PART_LIMIT * CHAR_LIMIT) }),
        0,
      ),
    { message: /part limit/ },
  );
});

test('createDshCodec stamps the identity on rows and decode ignores it', () => {
  const codec = createDshCodec({ actorId: 'user-7', assistantId: 'dsh' });
  const input = userEvent(3, [{ type: 'text', text: 'hi' }]);
  const row = codec.encodeMessage(input, 3);
  // The identity rides on the row; the default codec writes none of it.
  assert.equal(row.actor_id, 'user-7');
  assert.equal(row.assistant_id, 'dsh');
  const plain = dshCodec.encodeMessage(input, 3);
  assert.ok(!('actor_id' in plain));
  assert.ok(!('assistant_id' in plain));
  // The identity fields are platform attribution, never part of the event
  // payload: rows with or without them decode identically.
  assert.deepEqual(
    codec.decodeMessage({ ...row, seq: 4 }).payload,
    dshCodec.decodeMessage({ ...plain, seq: 4 }).payload,
  );
});

test('recall refs ride losslessly in the recall message source and tool result meta', () => {
  const ref = {
    id: 'mem-1',
    version: '2026-12-26T00:00:00.000000001Z',
    digest: 'rendered-digest',
    contentDigest: 'content-digest',
    block: 0,
    start: 24,
    end: 60,
  };
  // The auto-recall user message carries its refs in data.source.memories
  // (CODEC.md「召回引用」): the row stays runtime and skipped for extraction,
  // and decode returns the refs byte-for-byte.
  const recall = userEvent(0, [{ type: 'text', text: '[AgentArts memory] …' }], {
    kind: 'agentarts-memory',
    form: 'recall',
    memories: [ref],
  });
  const { row, decoded } = roundTrip(recall);
  assert.equal(row.skip_extract, true);
  assert.equal(meta(row).visibility, 'runtime');
  assert.deepEqual((decoded.payload.data as { source: { memories: unknown[] } }).source.memories, [
    ref,
  ]);

  // The search tool's result carries the same shape inside
  // data.meta.agentartsMemory.memories and round-trips identically.
  const result = event('tool/result', 1, {
    turn: 1,
    step: 1,
    meta: { agentartsMemory: { memories: [ref] } },
    message: {
      id: 'r1',
      role: 'tool',
      source: { kind: 'tool', callId: 'call-1' },
      toolCallId: 'call-1',
      content: [{ type: 'text', text: '- [0.91] (semantic) fact' }],
    },
  });
  const round = roundTrip(result);
  assert.deepEqual(
    (round.decoded.payload.data as { meta: { agentartsMemory: { memories: unknown[] } } }).meta
      .agentartsMemory.memories,
    [ref],
  );
  assert.equal(meta(round.row).visibility, 'runtime');
});
