import { test } from 'vitest';
import assert from 'node:assert/strict';

import {
  dshCodec,
  type DshEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import {
  EXTRACT_TEXT_LIMIT,
  extractableRow,
  type MessageRow,
} from '../../../../packages/dsh-agentarts-memory/src/shared/message-parts.js';

// Guards for the extraction copy the codec writes on tool rows and for the
// row-qualification twin the read side re-derives. Ported from the reviewed
// session-persistence plugin suite that designed the wire format.

type Payload = DshEvent['payload'];

const event = (
  type: string,
  seq: number,
  data: unknown,
  extra: Record<string, unknown> = {},
): DshEvent =>
  ({
    type,
    payload: { type, seq, time: 2000, surfaceOp: 'append', ...extra, data } as Payload,
  }) as DshEvent;
const userEvent = (seq: number, content: unknown, source: unknown = { kind: 'user' }): DshEvent =>
  event('user/message', seq, { source, content });
const assistantEvent = (
  seq: number,
  content: unknown,
  data: Record<string, unknown> = {},
): DshEvent =>
  event('assistant/message', seq, {
    message: { id: `a${seq}`, role: 'assistant', content },
    ...data,
  });
const toolCallEvent = (seq: number, callId: string, name: string, args: string): DshEvent =>
  event('tool/call', seq, { callId, name, arguments: args });
const toolResultEvent = (seq: number, toolCallId: string, text: string): DshEvent =>
  event('tool/result', seq, { message: { content: [{ type: 'text', text }], toolCallId } });

const encoded = (input: DshEvent, offset = input.payload.seq) => ({
  row: dshCodec.encodeMessage(input, offset),
  record: input,
});
const allowed = (input: DshEvent, rowSeq = input.payload.seq + 1) => ({
  row: dshCodec.encodeMessage(input, input.payload.seq, true) as MessageRow & { seq?: number },
  decoded: dshCodec.decodeMessage({
    ...(dshCodec.encodeMessage(input, input.payload.seq, true) as MessageRow),
    seq: rowSeq,
  }),
  record: input,
});
const meta = (row: MessageRow) => JSON.parse(row.meta).harness;
const head = (row: MessageRow): string => (row.parts[0] as { text: string }).text;

test('extraction allowed drops skip_extract only for eligible dialogue rows', () => {
  const eligible = [
    userEvent(1, [{ type: 'text', text: '你好' }]),
    assistantEvent(2, [{ type: 'text', text: '回答' }]),
  ];
  for (const input of eligible) {
    const { row, decoded } = allowed(input);
    assert.equal(row.skip_extract, false, input.type);
    assert.equal(meta(row).visibility, 'dialogue');
    assert.equal(
      extractableRow(row, decoded.payload),
      true,
      'a written false row re-qualifies from its stored projection',
    );
  }
  const skipped = [
    userEvent(3, [{ type: 'text', text: '你好' }], { kind: 'system' }),
    assistantEvent(4, [{ type: 'text', text: '回答' }], { interrupted: true }),
    userEvent(5, [{ type: 'text', text: '   ' }]),
    userEvent(6, [
      { type: 'text', text: '请查天气' },
      { type: 'tool-call', id: 'c1', name: 'run', arguments: '{}' },
    ]),
    userEvent(9, [{ type: 'reasoning', text: '推理' }]),
    event('session/end-seed', 10, { inherited: true }),
  ];
  for (const input of skipped) {
    const { row } = allowed(input);
    assert.equal(row.skip_extract, true, input.type);
  }
  assert.equal(
    encoded(eligible[0]!).row.skip_extract,
    true,
    'without the flag every row stays skipped',
  );
});

test('allowed tool rows carry a marked extraction copy and stay runtime', () => {
  const call = allowed(toolCallEvent(1, 'c1', 'getWeather', '{"city":"北京"}'));
  assert.equal(call.row.skip_extract, false);
  assert.equal(call.row.role, 'tool');
  assert.equal(meta(call.row).visibility, 'runtime');
  assert.equal(meta(call.row).extract, 'tool-call');
  assert.deepEqual(
    call.row.parts.map((part) => part.type),
    ['text', 'tool_call', 'data'],
  );
  assert.equal(head(call.row), '[dsh:tool-call id=c1 name=getWeather]\n{"city":"北京"}');
  assert.deepEqual(call.decoded.payload, call.record.payload, 'the copy is stripped on restore');
  assert.equal(extractableRow(call.row, call.decoded.payload), true);

  const result = allowed(toolResultEvent(2, 'c1', 'done'));
  assert.equal(result.row.skip_extract, false);
  assert.equal(meta(result.row).extract, 'tool-result');
  assert.deepEqual(
    result.row.parts.map((part) => part.type),
    ['text', 'tool_result', 'data'],
  );
  assert.equal(head(result.row), '[dsh:tool-result id=c1]\ndone');
  assert.equal(extractableRow(result.row, result.decoded.payload), true);
});

test('tool rows without surfaceOp still extract, raw fallbacks keep a bounded copy', () => {
  const bare = event('tool/call', 3, { callId: 'c3', name: 'run', arguments: '{}' });
  delete (bare.payload as Record<string, unknown>).surfaceOp;
  const { row, decoded } = allowed(bare);
  assert.equal(row.skip_extract, false, 'tool extraction does not require surfaceOp');
  assert.equal(extractableRow(row, decoded.payload), true);

  // Multi-block result: native projection fails, the copy joins the text blocks.
  const multi = allowed(
    event('tool/result', 4, {
      message: {
        content: [
          { type: 'text', text: '第一段' },
          { type: 'image', url: 'x' },
          { type: 'text', text: '第二段' },
        ],
        toolCallId: 'c4',
      },
    }),
  );
  assert.equal(meta(multi.row).encoding, 'raw');
  assert.equal(meta(multi.row).extract, 'tool-result');
  assert.equal(multi.row.skip_extract, false);
  assert.equal(head(multi.row), '[dsh:tool-result id=c4]\n第一段\n第二段');
  assert.equal(head(multi.row).includes('image'), false, 'binary blocks never enter the copy');
  assert.deepEqual(multi.decoded.payload, multi.record.payload);
  assert.equal(extractableRow(multi.row, multi.decoded.payload), true);

  // An invalid call id fails native projection but stays in the copy.
  const bad = allowed(toolCallEvent(5, 'bad.id', 'run', '{}'));
  assert.equal(meta(bad.row).encoding, 'raw');
  assert.equal(meta(bad.row).extract, 'tool-call');
  assert.equal(bad.row.skip_extract, false);
  assert.equal(head(bad.row), '[dsh:tool-call id=bad.id name=run]\n{}');
  assert.equal(extractableRow(bad.row, bad.decoded.payload), true);

  // A result without usable text falls back to the id line.
  const empty = allowed(
    event('tool/result', 6, {
      message: { content: [{ type: 'image', url: 'x' }], toolCallId: 'c6' },
    }),
  );
  assert.equal(head(empty.row), '[dsh:tool-result id=c6]\n(no textual content)');
});

test('oversized copies truncate with a marker while persistence keeps the full payload', () => {
  const args = 'y'.repeat(EXTRACT_TEXT_LIMIT + 100);
  const big = allowed(toolCallEvent(7, 'c1', 'run', args));
  assert.equal(big.row.skip_extract, false);
  assert.ok(head(big.row).endsWith('…[dsh:truncated]'));
  assert.ok([...head(big.row)].length <= EXTRACT_TEXT_LIMIT);
  assert.equal(
    extractableRow(big.row, big.decoded.payload),
    true,
    'truncated copies re-derive exactly',
  );
  assert.equal(big.decoded.payload.data.arguments, args);
});

test('a copy that would overflow the part limit is dropped and the row stays skipped', () => {
  const sized = (n: number) => allowed(toolCallEvent(8, 'c1', 'run', 'z'.repeat(n)));
  const dropped = sized(950000);
  assert.equal(meta(dropped.row).encoding, 'raw');
  assert.equal(meta(dropped.row).extract, undefined);
  assert.equal(dropped.row.skip_extract, true);
  assert.equal(
    dropped.row.parts.some((part) => part.type === 'text'),
    false,
    'no extraction copy survives',
  );
  const kept = sized(890000);
  assert.equal(meta(kept.row).extract, 'tool-call');
  assert.equal(kept.row.skip_extract, false);
});

test('a tampered or detached extraction copy cannot qualify', () => {
  const call = allowed(toolCallEvent(9, 'c1', 'run', '{}'));
  const tampered = structuredClone(call.row) as MessageRow & { seq?: number };
  tampered.parts[0] = { type: 'text', text: '[dsh:tool-call id=c1 name=evil]\n{}' };
  assert.equal(
    extractableRow(tampered, call.decoded.payload),
    false,
    'the copy must match the event',
  );

  const detached = structuredClone(call.row) as MessageRow & { seq?: number };
  detached.parts.shift();
  assert.equal(
    extractableRow(detached, call.decoded.payload),
    false,
    'the marker demands its copy',
  );

  const runtime = encoded(userEvent(10, [{ type: 'text', text: '你好' }], { kind: 'system' })).row;
  const runtimePayload = dshCodec.decodeMessage({ ...runtime, seq: 11 }).payload;
  assert.equal(
    extractableRow({ ...runtime, skip_extract: false }, runtimePayload),
    false,
    'a flipped runtime row without a copy stays unqualified',
  );
});

test('a stored false row must qualify again and a flipped runtime row does not', () => {
  const mixed = allowed(
    userEvent(2, [
      { type: 'text', text: '请查天气' },
      { type: 'tool-call', id: 'c1', name: 'run', arguments: '{}' },
    ]),
  );
  assert.equal(mixed.row.skip_extract, true, 'mixed rows stay skipped even though they project');
  assert.equal(extractableRow(mixed.row, mixed.decoded.payload), false);

  const forged = encoded(userEvent(3, [{ type: 'text', text: '你好' }], { kind: 'system' })).row;
  const forgedPayload = dshCodec.decodeMessage({ ...forged, seq: 4 }).payload;
  assert.equal(
    extractableRow({ ...forged, skip_extract: false }, forgedPayload),
    false,
    'flipping the flag alone cannot qualify a runtime row',
  );

  const raw = encoded(event('turn/start', 4, {})).row;
  const rawPayload = dshCodec.decodeMessage({ ...raw, seq: 5 }).payload;
  assert.equal(
    extractableRow({ ...raw, skip_extract: false }, rawPayload),
    false,
    'a raw row never qualifies',
  );
});

test('decode checks the native role and verifies a marked copy even when extraction is skipped', () => {
  const user = allowed(userEvent(0, [{ type: 'text', text: 'hello' }])).row;
  for (const role of ['tool', 'system', 'assistant']) {
    assert.throws(() => dshCodec.decodeMessage({ ...user, role, seq: 1 }), /role/);
  }
  const call = allowed(toolCallEvent(0, 'c1', 'run', '{}')).row;
  for (const skip_extract of [false, true]) {
    const row = { ...structuredClone(call), seq: 1, skip_extract };
    row.parts[0] = { type: 'text', text: 'tampered' };
    assert.throws(() => dshCodec.decodeMessage(row), /extraction copy/);
  }
});
