import { expect, test } from 'vitest';
import { memoryContentView } from '../../../../packages/dsh-agentarts-memory/src/client/memory-content.js';
import { memoryBody } from '../../../../packages/dsh-agentarts-memory/src/shared/memory-content.js';

test.each([
  ['summary', '<global_summary>Summary text.</global_summary>\n<delta_detailed_summary><topic name="Topic A">A detail.</topic><topic name="Topic B">Another detail.</topic></delta_detailed_summary>', 'Summary text.', 'Summary text.\n\nTopic A\nA detail.\n\nTopic B\nAnother detail.'],
  ['semantic', '{"fact":"Restart before switching storage."}', 'Restart before switching storage.', 'Restart before switching storage.'],
  ['semantic', '{"fact":"  Restart before switching storage.  "}', 'Restart before switching storage.', 'Restart before switching storage.'],
  ['user_preference', '{"context":"全年回顾","preference":"先找记忆","categories":["memory","personalization"]}', '先找记忆', '先找记忆\n\n全年回顾\n\nmemory · personalization'],
  ['user_preference', '{"context":"  全年回顾  ","preference":" 先找记忆 ","categories":[" memory ","personalization"]}', '先找记忆', '先找记忆\n\n全年回顾\n\nmemory · personalization'],
  ['episodic', '年末请求写信 → 询问是否查过记忆 → 结果未知', '年末请求写信', '年末请求写信\n\n询问是否查过记忆\n\n结果未知'],
  ['procedural', '**Title**: 撰写回顾信\n**Use Cases**: 年末回顾\n**Key Hints**:\n- 保持具体\n**Source**: auto_extracted', '撰写回顾信', '撰写回顾信\n**Use Cases**: 年末回顾\n**Key Hints**:\n- 保持具体'],
  ['procedural', '1. **Title**: 汽车销售合同审查\n**Use Cases**: 审查购车合同\n**Key Hints**:\n- 核对交付确认书\n**Source**: auto_extracted', '汽车销售合同审查', '汽车销售合同审查\n**Use Cases**: 审查购车合同\n**Key Hints**:\n- 核对交付确认书'],
  ['procedural', '2) **Title**: 交付核对\n**Use Cases**: 交付确认', '交付核对', '交付核对\n**Use Cases**: 交付确认'],
])('shows readable preview and detail for %s', (strategy, content, preview, detail) => {
  expect(memoryContentView(content, strategy)).toEqual({ preview, detail });
});

test.each([
  ['summary', '<global_summary>Summary &amp; details &#x4E2D;</global_summary>', 'Summary & details 中', 'Summary & details 中'],
  ['summary', '<global_summary>Summary.</global_summary>\n<delta_detailed_summary />', 'Summary.', 'Summary.'],
  ['summary', '<global_summary>Summary.</global_summary>\n<delta_detailed_summary>\n<topic name = \'Topic A\'>A &lt; detail.</topic>\n</delta_detailed_summary>', 'Summary.', 'Summary.\n\nTopic A\nA < detail.'],
])('shows readable preview and detail for %s', (strategy, content, preview, detail) => {
  expect(memoryContentView(content, strategy)).toEqual({ preview, detail });
});

test.each([
  ['summary', '<global_summary>Incomplete XML'],
  ['summary', '<global_summary>Summary.</global_summary>tail'],
  ['summary', '<global_summary>Summary.</global_summary><delta_detailed_summary><topic name="Topic">Detail</topic></delta_detailed_summary><global_summary>Extra.</global_summary>'],
  ['summary', '<global_summary>Summary.</global_summary><delta_detailed_summary><topic>Detail</topic></delta_detailed_summary>'],
  ['summary', '<global_summary>Summary.</global_summary><delta_detailed_summary><topic name="Topic" extra="x">Detail</topic></delta_detailed_summary>'],
  ['summary', '<global_summary>Summary.</global_summary><delta_detailed_summary><topic name="Topic"><b>Detail</b></topic></delta_detailed_summary>'],
  ['summary', '<global_summary>Summary.</global_summary><delta_detailed_summary><topic name="Topic"></topic></delta_detailed_summary>'],
  ['summary', '<global_summary>Summary.</global_summary><delta_detailed_summary><topic name="A" name="B">Detail</topic></delta_detailed_summary>'],
  ['summary', '<!DOCTYPE x><global_summary>Summary.</global_summary>'],
  ['summary', '<global_summary>Summary & details</global_summary>'],
  ['summary', '<global_summary>Summary.</global_summary><delta_detailed_summary><topic name="Topic">Detail</topic>'],
  ['summary', '<global_summary>Summary.</global_summary><!-- comment -->'],
  ['summary', '<global_summary></global_summary>'],
  ['summary', '<delta_detailed_summary><topic name="Topic">Detail</topic></delta_detailed_summary><global_summary>Summary.</global_summary>'],
  ['semantic', '{"fact":'],
  ['semantic', '{"fact":"Deploy Fridays.","status":"proposal"}'],
  ['semantic', '{"fact":"Deploy Fridays.","extra":{"nested":1}}'],
  ['user_preference', '{"context":"No preference field"}'],
  ['user_preference', '{"preference":"先找记忆","scope":"project"}'],
  ['user_preference', '{"preference":"先找记忆","extra":{"nested":1}}'],
  ['user_preference', '{"preference":"先找记忆","context":7}'],
  ['user_preference', '{"preference":"先找记忆","categories":[1]}'],
  ['user_preference', '{"preference":"先找记忆","categories":["a,b"]}'],
  ['user_preference', '{"preference":"先找记忆","categories":["a\\nb"]}'],
  ['procedural', 'Old plain text'],
  ['procedural', '1. 这不是可识别的过程记忆'],
  ['unknown', '<img src=invalid>'],
])('keeps unrecognized %s content literal', (strategy, content) => {
  expect(memoryContentView(content, strategy)).toEqual({ preview: content, detail: content });
});

test('host memoryBody decodes recognized wrappers conservatively', () => {
  expect(memoryBody({ content: '{"fact":"Restart."}', strategyType: 'semantic' })).toBe('Restart.');
  expect(
    memoryBody({
      content: '{"fact":"Restart.","status":"proposal"}',
      strategyType: 'semantic',
    }),
  ).toBe('{"fact":"Restart.","status":"proposal"}');
  expect(
    memoryBody({
      content:
        '{"context":"全年回顾","preference":"先找记忆","categories":["memory","personalization"]}',
      strategyType: 'user_preference',
    }),
  ).toBe('先找记忆\nContext: 全年回顾\nCategories: memory, personalization');
  expect(
    memoryBody({
      content: '{"preference":"先找记忆","scope":"project"}',
      strategyType: 'user_preference',
    }),
  ).toBe('{"preference":"先找记忆","scope":"project"}');
  expect(
    memoryBody({
      content:
        '<global_summary>Summary.</global_summary><delta_detailed_summary><topic name="Topic">Detail.</topic></delta_detailed_summary>',
      strategyType: 'summary',
    }),
  ).toBe('Summary.\n\nNew details:\nTopic:\nDetail.');
  expect(
    memoryBody({ content: '<global_summary>Incomplete', strategyType: 'summary' }),
  ).toBe('<global_summary>Incomplete');
  expect(memoryBody({ content: 'plain text', strategyType: 'episodic' })).toBe('plain text');
});
