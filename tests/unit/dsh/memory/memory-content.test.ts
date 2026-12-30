import { expect, test } from 'vitest';
import { memoryContentView } from '../../../../packages/dsh-agentarts-memory/src/client/memory-content.js';

test.each([
  ['summary', '<global_summary>Summary text.</global_summary>\n<delta_detailed_summary><topic name="Topic A">A detail.</topic><topic name="Topic B">Another detail.</topic></delta_detailed_summary>', 'Summary text.', 'Summary text.\n\nTopic A\nA detail.\n\nTopic B\nAnother detail.'],
  ['semantic', '{"fact":"Restart before switching storage."}', 'Restart before switching storage.', 'Restart before switching storage.'],
  ['user_preference', '{"context":"全年回顾","preference":"先找记忆","categories":["memory","personalization"]}', '先找记忆', '先找记忆\n\n全年回顾\n\nmemory · personalization'],
  ['episodic', '年末请求写信 → 询问是否查过记忆 → 结果未知', '年末请求写信', '年末请求写信\n\n询问是否查过记忆\n\n结果未知'],
  ['procedural', '**Title**: 撰写回顾信\n**Use Cases**: 年末回顾\n**Key Hints**:\n- 保持具体\n**Source**: auto_extracted', '撰写回顾信', '撰写回顾信\nUse Cases: 年末回顾\nKey Hints:\n- 保持具体'],
])('shows readable preview and detail for %s', (strategy, content, preview, detail) => {
  expect(memoryContentView(content, strategy)).toEqual({ preview, detail });
});

test.each([
  ['summary', '<global_summary>Incomplete XML'],
  ['semantic', '{"fact":'],
  ['user_preference', '{"context":"No preference field"}'],
  ['procedural', 'Old plain text'],
  ['unknown', '<img src=invalid>'],
])('keeps unrecognized %s content literal', (strategy, content) => {
  expect(memoryContentView(content, strategy)).toEqual({ preview: content, detail: content });
});
