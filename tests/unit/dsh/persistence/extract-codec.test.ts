import { test } from 'vitest';
import assert from 'node:assert/strict';

import {
  dshCodec,
  type DshEvent,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import {
  extractableRow,
  type MessageRow,
} from '../../../../packages/dsh-agentarts-memory/src/shared/message-parts.js';
import legacySamples from './legacy-codec-samples.json' with { type: 'json' };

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

test('allowed tool rows project native parts and stay runtime', () => {
  const bare = event('tool/call', 1, {
    callId: 'c1',
    name: 'getWeather',
    arguments: '{"city":"北京"}',
  });
  delete bare.payload.surfaceOp;
  const call = allowed(bare);
  const result = allowed(toolResultEvent(2, 'c1', 'done'));

  for (const { row, decoded, record } of [call, result]) {
    assert.equal(row.skip_extract, false);
    assert.equal(row.role, 'tool');
    assert.equal(meta(row).encoding, 'projected');
    assert.equal(meta(row).visibility, 'runtime');
    assert.equal(meta(row).extract, undefined);
    assert.equal(row.parts.length, 2);
    assert.equal(row.parts[1]?.type, 'data');
    assert.deepEqual(decoded.payload, record.payload);
    assert.equal(extractableRow(row, decoded.payload), true);
  }
  assert.deepEqual(call.row.parts[0], {
    type: 'tool_call',
    tool_call: { id: 'c1', name: 'getWeather', arguments: '{"city":"北京"}' },
  });
  assert.deepEqual(result.row.parts[0], {
    type: 'tool_result',
    tool_result: { tool_call_id: 'c1', content: 'done' },
  });
});

test('unprojectable tool events keep their full payload and skip extraction', () => {
  const inputs = [
    event('tool/result', 4, {
      message: {
        content: [
          { type: 'text', text: '第一段' },
          { type: 'image', url: 'fixture' },
          { type: 'text', text: '第二段' },
        ],
        toolCallId: 'c4',
      },
    }),
    toolCallEvent(5, 'bad.id', 'run', '{}'),
    toolCallEvent(6, 'c6', 'run', 'y'.repeat(100001)),
  ];
  for (const input of inputs) {
    const { row, decoded, record } = allowed(input);
    assert.equal(meta(row).encoding, 'raw');
    assert.equal(row.skip_extract, true);
    assert.ok(row.parts.every((part) => part.type === 'data'));
    assert.deepEqual(decoded.payload, record.payload);
    assert.throws(
      () => dshCodec.decodeMessage({ ...row, seq: decoded.seq + 1, skip_extract: false }),
      /extraction copy/,
    );
  }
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

test('legacy marked rows decode losslessly and re-qualify through their frozen copy', () => {
  // The fixture was produced by the pre-refactor dsh/v1 encoder at commit
  // 6bae905 (git:HEAD): tool rows carried a derived text extraction copy as
  // their first part instead of the native tool projection.
  const fixture = legacySamples as {
    source: string;
    samples: Array<{
      label: string;
      event: { payload: unknown };
      row: MessageRow & { seq: number };
    }>;
  };
  for (const sample of fixture.samples) {
    const row = structuredClone(sample.row) as MessageRow & { seq: number };
    const decoded = dshCodec.decodeMessage(row);
    const payload = decoded.payload as DshEvent['payload'];
    assert.deepEqual(
      payload,
      sample.event.payload as DshEvent['payload'],
      `${sample.label} decodes losslessly`,
    );
    assert.equal(row.skip_extract, false, sample.label);
    assert.equal(extractableRow(row, payload), true, `${sample.label} re-qualifies`);
  }

  // Truncated copies restore the full arguments: the copy is bounded, the
  // persisted payload is not.
  const truncated = fixture.samples.find((s) => s.label === 'tool-call-truncated-args')!;
  const copy = (truncated.row.parts[0] as { text: string }).text;
  assert.ok(copy.endsWith('…[dsh:truncated]'));
  assert.ok([...copy].length <= 8000);
  assert.equal(
    (dshCodec.decodeMessage(structuredClone(truncated.row)).payload as DshEvent['payload']).data
      .arguments,
    'y'.repeat(8100),
  );

  // Tampering the copy is rejected even when skip_extract stays false…
  const tampered = structuredClone(
    fixture.samples.find((s) => s.label === 'tool-call-projected')!.row,
  ) as MessageRow & { seq: number };
  (tampered.parts[0] as { text: string }).text = '[dsh:tool-call id=c1 name=evil]\n{}';
  assert.throws(() => dshCodec.decodeMessage(tampered), /extraction copy/);

  // …and so is flipping skip_extract to true (the copy is still re-derived).
  const skipped = structuredClone(tampered);
  const untampered = structuredClone(
    fixture.samples.find((s) => s.label === 'tool-call-projected')!.row,
  ) as MessageRow & { seq: number };
  (skipped.parts[0] as { text: string }).text = (untampered.parts[0] as { text: string }).text;
  skipped.skip_extract = true;
  assert.equal(extractableRow(skipped, dshCodec.decodeMessage(untampered).payload), true);
  (skipped.parts[0] as { text: string }).text = 'tampered';
  assert.throws(() => dshCodec.decodeMessage(skipped), /extraction copy/);
  // A legacy marked row and a fresh native-projection row of the same codec
  // coexist in one session: both decode on their own offsets.
  const fresh = dshCodec.encodeMessage(
    structuredClone(toolCallEvent(20, 'c20', 'run', '{}')) as DshEvent,
    20,
    true,
  ) as MessageRow & { seq: number };
  fresh.seq = 21;
  const legacy = structuredClone(
    fixture.samples.find((s) => s.label === 'tool-result-projected')!.row,
  ) as MessageRow & { seq: number };
  legacy.seq = 3;
  for (const row of [fresh, legacy]) {
    assert.deepEqual(dshCodec.decodeMessage(row).payload, {
      type: row === fresh ? 'tool/call' : 'tool/result',
      data:
        row === fresh
          ? { callId: 'c20', name: 'run', arguments: '{}' }
          : { message: { content: [{ type: 'text', text: 'done' }], toolCallId: 'c1' } },
      seq: row === fresh ? 20 : 2,
      time: 2000,
      surfaceOp: 'append',
    });
  }
  assert.equal(meta(fresh).extract, undefined, 'new rows carry no legacy marker');
});

test('decode checks role and tool projection fields', () => {
  const user = allowed(userEvent(0, [{ type: 'text', text: 'hello' }])).row;
  for (const role of ['tool', 'system', 'assistant']) {
    assert.throws(() => dshCodec.decodeMessage({ ...user, role, seq: 1 }), /role/);
  }

  const call = allowed(toolCallEvent(0, 'c1', 'run', '{}')).row;
  const invalidCall = {
    ...call,
    seq: 1,
    parts: [
      { type: 'tool_call' as const, tool_call: { id: 'bad.id', name: 'run', arguments: '{}' } },
      ...call.parts.slice(1),
    ],
  };
  assert.throws(() => dshCodec.decodeMessage(invalidCall), /extraction copy/);
});
