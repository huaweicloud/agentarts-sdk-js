import { describe, expect, it } from 'vitest';
import {
  parseChatRequest,
  parseInterruptRequest,
  parsePageIndex,
  parsePlaygroundRequest,
  validateChatEvent,
  validateHistoryPage,
  validateInterruptResponse,
  validateResumedTurnId,
} from '../../../packages/agentarts-protocol-managed-chat/src/validation.js';
import type { ManagedChatContext } from '../../../packages/agentarts-protocol-managed-chat/src/contract.js';
import type {
  ManagedAgentChatEvent,
  ManagedAgentHistoryMessage,
} from '@huaweicloud/agentarts-sdk/sdk/service';

const ctx: ManagedChatContext = {
  sessionId: 's',
  requestId: 'r',
  principal: { tenantId: 'org', subject: 'user' },
  signal: new AbortController().signal,
};

describe('Playground request validation', () => {
  const id = 'ABCDEF01-0123-FFFF-0123-123456789ABC';

  it('preserves the full per-turn configuration for the handler', () => {
    const body = {
      query: 'hello',
      project_dir: '/workspace/project',
      system_prompt: 'Answer briefly',
      model: [{ provider_id: id, model_id: id, gateway_id: id }],
      allowed_tools: ['read_file', 'custom_tool'],
      skills: [{ skill_id: id, skill_name: 'review', description: '', version: 10000 }],
      tools: { mcp: [{ id, name: 'tools-1' }] },
      memory: { id, name: 'Memory-1', api_key: 'sk-' + 'ab'.repeat(16) },
    };
    expect(parsePlaygroundRequest(body)).toEqual(body);
  });

  it('accepts an empty query, omitted overrides and partial configuration objects', () => {
    for (const body of [
      { query: '' },
      {
        query: '',
        system_prompt: '',
        model: [],
        allowed_tools: [],
        skills: [],
        tools: { mcp: [] },
      },
      { query: '', model: [{}], skills: [{}], tools: { mcp: [{}] }, memory: {} },
      { query: '', skills: [{ version: 1 }], tools: {} },
    ]) {
      expect(parsePlaygroundRequest(body)).toEqual(body);
    }
  });

  it('accepts inclusive size limits, counts Unicode characters and permits repeated tools', () => {
    const body = {
      query: '🧪'.repeat(1048576),
      project_dir: '/' + '🧪'.repeat(999),
      system_prompt: '🧪'.repeat(32768),
      allowed_tools: Array(100).fill('🧪'.repeat(128)),
      skills: Array(50).fill({ skill_name: '🧪'.repeat(128), description: '🧪'.repeat(4096) }),
      tools: { mcp: Array(50).fill({ name: 'a'.repeat(40) }) },
      memory: { name: 'M'.repeat(48) },
    };
    expect(parsePlaygroundRequest(body)).toEqual(body);
  });

  it.each([
    ['missing query', {}],
    ['numeric query', { query: 1 }],
    ['query length', { query: '🧪'.repeat(1048577) }],
    ['pure answer', { request_id: 'r', source: 'ask_user_interrupt', status: 'skipped' }],
    ['mixed answer', { query: 'test', answers: [] }],
    ['relative directory', { query: '', project_dir: 'relative' }],
    ['root directory', { query: '', project_dir: '/' }],
    ['unsafe directory', { query: '', project_dir: '/x;y' }],
    ['directory length', { query: '', project_dir: '/' + '🧪'.repeat(1000) }],
    ['prompt length', { query: '', system_prompt: '🧪'.repeat(32769) }],
    ['model cardinality', { query: '', model: [{}, {}] }],
    ['provider ID', { query: '', model: [{ provider_id: 'provider' }] }],
    ['model ID', { query: '', model: [{ model_id: 'model' }] }],
    ['model gateway ID', { query: '', model: [{ gateway_id: 'gateway' }] }],
    ['allowed tool cardinality', { query: '', allowed_tools: Array(101).fill('tool') }],
    ['empty tool name', { query: '', allowed_tools: [''] }],
    ['tool name length', { query: '', allowed_tools: ['🧪'.repeat(129)] }],
    ['skill cardinality', { query: '', skills: Array(51).fill({}) }],
    ['completion-style skill', { query: '', skills: ['review'] }],
    ['skill ID', { query: '', skills: [{ skill_id: 'review' }] }],
    ['empty skill name', { query: '', skills: [{ skill_name: '' }] }],
    ['skill name length', { query: '', skills: [{ skill_name: '🧪'.repeat(129) }] }],
    ['skill description length', { query: '', skills: [{ description: '🧪'.repeat(4097) }] }],
    ['zero version', { query: '', skills: [{ version: 0 }] }],
    ['fractional version', { query: '', skills: [{ version: 1.5 }] }],
    ['large version', { query: '', skills: [{ version: 10001 }] }],
    ['MCP cardinality', { query: '', tools: { mcp: Array(51).fill({}) } }],
    ['MCP ID', { query: '', tools: { mcp: [{ id: 'gateway' }] } }],
    ['MCP name case', { query: '', tools: { mcp: [{ name: 'Wrong' }] } }],
    ['MCP name suffix', { query: '', tools: { mcp: [{ name: 'wrong-' }] } }],
    ['MCP minimum name length', { query: '', tools: { mcp: [{ name: 'a' }] } }],
    ['MCP maximum name length', { query: '', tools: { mcp: [{ name: 'a'.repeat(41) }] } }],
    ['memory ID', { query: '', memory: { id: 'memory' } }],
    ['memory name characters', { query: '', memory: { name: 'has space' } }],
    ['memory name length', { query: '', memory: { name: 'x'.repeat(49) } }],
  ])('rejects %s with HTTP 400', (_label, body) => {
    expect(() => parsePlaygroundRequest(body)).toThrowError(
      expect.objectContaining({ status: 400 }),
    );
  });

  it('reports the invalid memory credential field without including its value', () => {
    const body = { query: '', memory: { api_key: 'sk-' + 'AB'.repeat(16) } };
    expect(() => parsePlaygroundRequest(body)).toThrowError(
      expect.objectContaining({
        status: 400,
        message: 'Invalid playground request at memory.api_key',
      }),
    );
  });
});

describe('Managed Chat wire validation', () => {
  const turn = { session_id: 's', request_id: 'r' };
  const used = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
  const call = {
    name: 'read_file',
    tool_call_id: 'tool1',
    arguments: { file_path: '/tmp/x' },
  } as const;
  const examples = [
    { event: 'keepalive', data: turn },
    { event: 'chat.delta', data: { ...turn, content: 'first' } },
    { event: 'chat.reasoning', data: { ...turn, content: '' } },
    { event: 'chat.final', data: { ...turn, content: '', final_mode: 'replace_turn' } },
    { event: 'chat.error', data: { ...turn, error: 'Model unavailable' } },
    { event: 'chat.processing_status', data: { ...turn, is_processing: true, is_complete: false } },
    { event: 'chat.tool_call', data: { ...turn, tool_call: call } },
    {
      event: 'chat.tool_update',
      data: { ...turn, tool_name: 'read_file', tool_call_id: 'tool1', status: 'in_progress' },
    },
    { event: 'chat.tool_result', data: { result: 'done' } },
    {
      event: 'chat.usage_metadata',
      data: {
        ...turn,
        metadata: {
          usage_metadata: {
            ...used,
            model_name: 'example',
            cache_miss_tokens: null,
            cache_write_tokens: null,
          },
          total_latency_ms: 12,
          ttft_ms: 4,
          tpot_ms: 1,
          result_type: 'answer',
        },
      },
    },
    { event: 'chat.usage_summary', data: { ...turn, usage: used } },
    {
      event: 'context.usage',
      data: { session_id: 's', rate: 0, context_max: 10, tokens_used: 0, event_type: 'chat.usage' },
    },
    {
      event: 'chat.interrupt_result',
      data: {
        event_type: 'chat.interrupt_result',
        intent: 'pause',
        success: true,
        message: 'paused',
      },
    },
    {
      event: 'chat.invocation_paused',
      data: { ...turn, event_type: 'chat.invocation_paused', awaiting_user_input: true },
    },
    {
      event: 'chat.ask_user_question',
      data: { request_id: 'r', source: 'ask_user_interrupt', questions: [{ question: 'Where?' }] },
    },
  ] satisfies ManagedAgentChatEvent[];
  it.each(examples)('accepts the $event callback shape', (frame) => {
    expect(validateChatEvent(frame, ctx)).toMatchObject(frame);
  });
  it('validates all history record shapes and preserves callback ordering', () => {
    const messages = [
      { role: 'assistant', event_type: 'chat.usage_metadata', usage: used },
      { role: 'assistant', event_type: 'chat.final', content: 'Done.' },
      {
        role: 'assistant',
        event_type: 'chat.ask_user_question',
        source: 'confirm_interrupt',
        questions: [{ question: 'Continue?' }],
      },
      {
        role: 'assistant',
        event_type: 'chat.tool_result',
        tool_result: { result: 'yes', tool_name: 'read_file', tool_call_id: 't1' },
      },
      { role: 'assistant', event_type: 'chat.tool_call', tool_call: call },
      { role: 'user', content: 'Hello' },
    ] satisfies ManagedAgentHistoryMessage[];
    expect(validateHistoryPage({ messages, totalPages: 3 }, ctx)).toEqual({
      messages,
      totalPages: 3,
    });
  });
  it('distinguishes a new turn from an answer and keeps their wire fields', () => {
    const start = { query: '', skills: ['review'], project_dir: '/tmp/project' };
    const resume = {
      request_id: 'q2',
      status: 'answered',
      source: 'ask_user_interrupt',
      answers: [{ selected_options: [], custom_input: 'yes' }],
    };
    expect(parseChatRequest(start)).toEqual(start);
    expect(parseChatRequest(resume)).toEqual(resume);
    expect(parseChatRequest({ ...resume, status: 'skipped', answers: [] })).toMatchObject({
      status: 'skipped',
    });
  });
  it('applies OpenAPI string limits to Unicode characters', () => {
    const body = { query: 'x', skills: ['😀'.repeat(64)] };
    expect(parseChatRequest(body)).toEqual(body);
    expect(() => parseChatRequest({ query: 'x', skills: ['😀'.repeat(65)] })).toThrow();
  });
  it.each([
    null,
    {},
    { query: 7 },
    { query: 'x', request_id: 'q' },
    { query: '', skills: ['a', 'a'] },
    { query: '', project_dir: '/' },
    { query: '', project_dir: '/x|y' },
    { request_id: 'r', source: 'permission_interrupt', status: 'answered', answers: [] },
    {
      request_id: 'r',
      source: 'ask_user_interrupt',
      status: 'skipped',
      answers: [{ selected_options: ['yes'] }],
    },
    { request_id: 'r\nnext', source: 'ask_user_interrupt', status: 'skipped' },
    {
      request_id: 'r',
      source: 'confirm_interrupt',
      status: 'answered',
      answers: [{ selected_options: ['x', 'x'] }],
    },
  ])('rejects invalid chat bodies with 400: %j', (value) => {
    expect(() => parseChatRequest(value)).toThrowError(expect.objectContaining({ status: 400 }));
  });
  it('applies documented defaults to missing optional inputs', () => {
    expect(parseInterruptRequest(undefined)).toEqual({ intent: 'cancel' });
    expect(parseInterruptRequest({})).toEqual({ intent: 'cancel' });
    expect(parseInterruptRequest({ intent: 'resume' })).toEqual({ intent: 'resume' });
    expect(() => parseInterruptRequest({ intent: 'unknown' })).toThrow();
    expect(parsePageIndex(undefined)).toBe(1);
    expect(parsePageIndex('10000')).toBe(10000);
    for (const value of ['01x', '1.25', '', 0, 10001])
      expect(() => parsePageIndex(value)).toThrow();
  });
  it('allows a separate pause identifier but keeps SSE envelopes and ordinary events bound to the turn', () => {
    const question = {
      event: 'chat.ask_user_question',
      data: {
        source: 'ask_user_interrupt',
        questions: [{ question: 'Why?' }],
        request_id: 'question-2',
      },
    };
    expect(validateChatEvent({ ...question, id: ctx.requestId }, ctx).data).toEqual(question.data);
    expect(validateChatEvent({ ...question, id: '' }, ctx).id).toBe('');
    expect(
      validateChatEvent(
        {
          event: 'chat.invocation_paused',
          id: ctx.requestId,
          data: { request_id: 'question-2', session_id: ctx.sessionId, awaiting_user_input: true },
        },
        ctx,
      ).data,
    ).toMatchObject({ request_id: 'question-2', event_type: 'chat.invocation_paused' });
    expect(() => validateChatEvent({ ...question, id: 'other' }, ctx)).toThrow();
    expect(() =>
      validateChatEvent({ ...question, data: { ...question.data, session_id: 'other' } }, ctx),
    ).toThrow();
    expect(() =>
      validateChatEvent(
        { event: 'chat.delta', data: { ...turn, request_id: 'other', content: 'x' } },
        ctx,
      ),
    ).toThrow();
    expect(() =>
      validateChatEvent({ event: 'chat.delta', id: 'other', data: { ...turn, content: 'x' } }, ctx),
    ).toThrow();
  });
  it('accepts only SSE-safe, nonempty original turn IDs from a resume descriptor', () => {
    expect(validateResumedTurnId('original-turn')).toBe('original-turn');
    for (const invalid of ['', 'x\ny', 'x\ry', 'x\u0000y', 'r'.repeat(129), 7, null]) {
      expect(() => validateResumedTurnId(invalid)).toThrowError(
        expect.objectContaining({ status: 500 }),
      );
    }
  });
  it('populates required payload discriminators and context correlation on output', () => {
    const progress = { event: 'chat.processing_status', data: { ...turn, is_processing: true } };
    expect(validateChatEvent(progress, ctx)).toEqual({
      ...progress,
      data: { ...progress.data, event_type: progress.event },
    });
    const context = {
      event: 'context.usage',
      data: { session_id: 's', tokens_used: 0, rate: 0, context_max: 100 },
    };
    expect(validateChatEvent(context, ctx)).toEqual({
      ...context,
      data: { ...context.data, event_type: 'chat.usage', request_id: 'r' },
    });
  });
  it('rejects malformed callback output before serialization', () => {
    for (const frame of [
      { event: 'web.response', data: { accepted: true, session_id: 's' } },
      { event: 'future.invalid', data: {} },
      { event: 'keepalive', data: { session_id: 'other', request_id: 'r' } },
      {
        event: 'chat.delta',
        id: 'r\nevent: bad',
        data: { session_id: 's', request_id: 'r', content: 'a' },
      },
      {
        event: 'chat.usage_summary',
        data: { session_id: 's', request_id: 'r', usage: { total_tokens: -1 } },
      },
    ])
      expect(() => validateChatEvent(frame, ctx)).toThrowError(
        expect.objectContaining({ status: 500 }),
      );
    expect(() => validateInterruptResponse({ ok: 'false', request_id: 'r' }, 'cancel')).toThrow();
    expect(() =>
      validateHistoryPage(
        { messages: Array(51).fill({ role: 'user', content: 'x' }), totalPages: 2 },
        ctx,
      ),
    ).toThrow();
    expect(() =>
      validateHistoryPage(
        { messages: [{ role: 'user', content: 'private', session_id: 'other' }], totalPages: 1 },
        ctx,
      ),
    ).toThrow();
    expect(validateHistoryPage({ messages: [], totalPages: 1 }, ctx)).toEqual({
      messages: [],
      totalPages: 1,
    });
    expect(() => validateHistoryPage({ messages: [], totalPages: 0 }, ctx)).toThrowError(
      expect.objectContaining({ status: 500 }),
    );
  });
});
