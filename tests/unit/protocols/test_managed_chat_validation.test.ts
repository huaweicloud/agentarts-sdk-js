import { describe, expect, it } from 'vitest';
import {
  createPlaygroundRequestParser,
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
  const model = { name: 'glm-5', base_url: 'http://model.example.test/v1' };
  const obs = { obs_url: 'https://obs.example.test/skill.zip?Signature=example', name: 'review' };
  const mcp = { id, name: 'tools-1', endpoint: 'https://example.test/mcp' };
  const tool = { name: 'browser_1', endpoint: 'https://example.test/browser' };

  const plugin = { name: 'code-linter', obs_url: 'https://bucket.example/code.zip?versionId=1' };

  it('accepts optional plugin metadata and enforces the default 0..10 range', () => {
    for (const plugins of [
      [],
      [plugin],
      Array(10).fill({
        ...plugin,
        id: 'x'.repeat(128),
        name: 'p'.repeat(128),
        description: 'd'.repeat(4096),
        type: 'custom',
      }),
    ]) {
      const body = { query: 'test', plugins };
      expect(parsePlaygroundRequest(body)).toEqual(body);
    }
    expect(() =>
      parsePlaygroundRequest({ query: 'test', plugins: Array(11).fill(plugin) }),
    ).toThrow();
  });

  it.each([
    { name: undefined },
    { name: '' },
    { name: 'x'.repeat(129) },
    { id: '' },
    { id: 'x'.repeat(129) },
    { description: 'x'.repeat(4097) },
    { obs_url: undefined },
    { obs_url: 'http://bucket.example/p.zip' },
    { obs_url: 'https://user:secret@bucket.example/p.zip' },
    { obs_url: 'https://bucket.example/p.zip?' + 'x'.repeat(16384) },
    ...[
      'Signature',
      'AccessKeyId',
      'X-Obs-Security-Token',
      'X-Amz-Credential',
      '%73ignature',
      'token',
      'Expires',
    ].map((key) => ({ obs_url: plugin.obs_url + '&' + key + '=secret' })),
  ])('rejects invalid plugin configuration %#', (fields) => {
    expect(() =>
      parsePlaygroundRequest({ query: 'test', plugins: [{ ...plugin, ...fields }] }),
    ).toThrow(/plugins/);
  });

  it('configures each array independently without changing other parsers or chat requests', () => {
    const parse = createPlaygroundRequestParser({
      maxSkills: 100,
      maxPlugins: 100,
      maxMcpServers: 0,
      maxAllowedTools: 1,
    });
    const body = {
      query: 'test',
      skills: Array(100).fill({ obs }),
      plugins: Array(100).fill(plugin),
      tools: { mcp_config: [] },
      allowed_tools: ['*'],
    };
    expect(parse(body)).toEqual(body);
    expect(() => parse({ ...body, plugins: Array(101).fill(plugin) })).toThrow(/plugins/);
    expect(() => parse({ ...body, skills: Array(101).fill({ obs }) })).toThrow(/skills/);
    expect(() => parse({ ...body, tools: { mcp_config: [mcp] } })).toThrow(/mcp_config/);
    expect(() => parse({ ...body, allowed_tools: ['a', 'b'] })).toThrow(/allowed_tools/);
    expect(() => parsePlaygroundRequest(body)).toThrow();
    expect(() =>
      parseChatRequest({ query: 'test', skills: Array.from({ length: 51 }, (_, n) => String(n)) }),
    ).toThrow();
  });

  it.each([-1, 1.5, Infinity, NaN])('rejects invalid host limit %s at startup', (maxPlugins) => {
    expect(() => createPlaygroundRequestParser({ maxPlugins })).toThrow();
  });

  it('preserves inline configuration, signed URLs and open MCP protocol details', () => {
    const body = {
      query: 'review',
      system_prompt: 'Answer briefly',
      model_config: {
        ...model,
        use_model_proxy: true,
        credential_provider_type: 'api_key',
        credential_provider_name: 'model-key',
      },
      allowed_tools: ['read_file', 'custom_tool'],
      skills: [{ obs: { ...obs, description: '' } }],
      tools: {
        mcp_config: [
          {
            ...mcp,
            auth_type: 'api_key',
            credential_provider_name: 'gateway-key',
            auth_location: 'header',
            auth_param_name: 'Authorization',
            protocol_type: 'mcp',
            protocol_configuration: {
              mcp: { search_configuration: { supported_versions: ['2025-03-26'] }, enabled: false },
              extension: [null, 0],
            },
          },
        ],
        browser: tool,
        code_interpreter: { ...tool, name: 'Code-1', credential_provider_name: 'tool-key' },
      },
    };
    expect(parsePlaygroundRequest(body)).toEqual(body);
  });

  it('preserves omitted fields and accepts the minimum required shapes', () => {
    for (const body of [
      { query: 'x' },
      { query: 'x', allowed_tools: [], skills: [], tools: {}, system_prompt: '' },
      { query: 'x', model_config: model, skills: [{ obs }], tools: { mcp_config: [mcp] } },
      {
        query: 'x',
        model_config: { ...model, use_model_proxy: false, credential_provider_name: 'native_key' },
      },
    ]) {
      expect(parsePlaygroundRequest(body)).toEqual(body);
    }
  });

  it('accepts inclusive limits and counts Unicode characters', () => {
    const body = {
      query: '🧪'.repeat(1048576),
      system_prompt: '🧪'.repeat(32768),
      allowed_tools: Array(100).fill('🧪'.repeat(128)),
      skills: Array(50).fill({
        obs: {
          obs_url: 'https://x/' + 'p'.repeat(16373),
          name: '🧪'.repeat(128),
          description: '🧪'.repeat(4096),
        },
      }),
      model_config: {
        name: '🧪'.repeat(128),
        base_url: 'https://x/' + 'm'.repeat(2038),
        credential_provider_name: 'A'.repeat(128),
      },
      tools: {
        mcp_config: Array(50).fill({ ...mcp, name: 'a'.repeat(40) }),
        browser: { name: 'B'.repeat(64), endpoint: 'https://x/' + 't'.repeat(2038) },
      },
    };
    expect(parsePlaygroundRequest(body)).toEqual(body);
  });

  it.each([
    ['missing query', { query: undefined }],
    ['empty query', { query: '' }],
    ['numeric query', { query: 1 }],
    ['query length', { query: '🧪'.repeat(1048577) }],
    ['mixed answer', { answers: [] }],
    ['removed work directory', { project_dir: '/workspace' }],
    ['removed model list', { model: [] }],
    ['removed memory', { memory: {} }],
    ['removed MCP field', { tools: { mcp: [] } }],
    ['prompt length', { system_prompt: '🧪'.repeat(32769) }],
    ['allowed tool count', { allowed_tools: Array(101).fill('read') }],
    ['empty allowed tool name', { allowed_tools: [''] }],
    ['allowed tool length', { allowed_tools: ['🧪'.repeat(129)] }],
    ['skill count', { skills: Array(51).fill({ obs }) }],
    ['old skill ID', { skills: [{ skill_id: id }] }],
    ['missing skill URL', { skills: [{ obs: { name: 'review' } }] }],
    ['missing skill name', { skills: [{ obs: { obs_url: obs.obs_url } }] }],
    ['skill URL scheme', { skills: [{ obs: { ...obs, obs_url: 'http://example.test/s' } }] }],
    [
      'skill URL length',
      { skills: [{ obs: { ...obs, obs_url: 'https://x/' + 'p'.repeat(16374) } }] },
    ],
    ['skill name length', { skills: [{ obs: { ...obs, name: '🧪'.repeat(129) } }] }],
    ['skill description length', { skills: [{ obs: { ...obs, description: '🧪'.repeat(4097) } }] }],
    ['missing model URL', { model_config: { name: 'model' } }],
    ['missing model name', { model_config: { base_url: model.base_url } }],
    ['model name length', { model_config: { ...model, name: '🧪'.repeat(129) } }],
    ['short model URL', { model_config: { ...model, base_url: 'short' } }],
    ['long model URL', { model_config: { ...model, base_url: 'https://x/' + 'x'.repeat(2039) } }],
    [
      'model credential name',
      { model_config: { ...model, credential_provider_name: 'invalid name' } },
    ],
    [
      'model credential type',
      { model_config: { ...model, use_model_proxy: true, credential_provider_type: 'iam' } },
    ],
    [
      'credential type without proxy',
      { model_config: { ...model, credential_provider_type: 'api_key' } },
    ],
    [
      'credential type with disabled proxy',
      { model_config: { ...model, use_model_proxy: false, credential_provider_type: 'api_key' } },
    ],
    ['proxy type', { model_config: { ...model, use_model_proxy: 'true' } }],
    ['MCP count', { tools: { mcp_config: Array(51).fill(mcp) } }],
    ['MCP fields', { tools: { mcp_config: [{}] } }],
    ['MCP ID', { tools: { mcp_config: [{ ...mcp, id: 'gateway' }] } }],
    ['MCP name', { tools: { mcp_config: [{ ...mcp, name: 'a-' }] } }],
    [
      'MCP endpoint scheme',
      { tools: { mcp_config: [{ ...mcp, endpoint: 'http://example.test/' }] } },
    ],
    ['MCP authentication', { tools: { mcp_config: [{ ...mcp, auth_type: 'iam' }] } }],
    ['MCP auth location', { tools: { mcp_config: [{ ...mcp, auth_location: 'query' }] } }],
    ['MCP auth parameter', { tools: { mcp_config: [{ ...mcp, auth_param_name: 'other' }] } }],
    ['MCP protocol', { tools: { mcp_config: [{ ...mcp, protocol_type: 'other' }] } }],
    [
      'MCP protocol configuration array',
      { tools: { mcp_config: [{ ...mcp, protocol_configuration: [] }] } },
    ],
    ['missing browser endpoint', { tools: { browser: { name: 'browser' } } }],
    ['browser name length', { tools: { browser: { ...tool, name: 'a'.repeat(65) } } }],
    ['interpreter name', { tools: { code_interpreter: { ...tool, name: 'bad name' } } }],
    [
      'interpreter credentials',
      { tools: { code_interpreter: { ...tool, credential_provider_name: '' } } },
    ],
  ])('rejects %s with HTTP 400', (_label, fields) => {
    expect(() => parsePlaygroundRequest({ query: 'test', ...fields })).toThrowError(
      expect.objectContaining({ status: 400 }),
    );
  });

  it('reports an invalid signed URL by field path only', () => {
    const body = {
      query: 'test',
      skills: [{ obs: { ...obs, obs_url: 'http://example.test/key?Signature=private' } }],
    };
    expect(() => parsePlaygroundRequest(body)).toThrowError(
      expect.objectContaining({
        status: 400,
        message: 'Invalid playground request at skills.0.obs.obs_url',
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
  it.each(['mcp__gateway-wqs__gaodemcp_maps_geo', '@team/code-linter.check', 'x'.repeat(256)])(
    'preserves dynamic tool %s across events and history',
    (name) => {
      const tool_call = { name, tool_call_id: 'call-1', arguments: { nested: ['test'] } };
      const ids = { tool_name: name, tool_call_id: tool_call.tool_call_id };
      const tool_result = { ...ids, result: 'done' };
      const frames: ManagedAgentChatEvent[] = [
        { event: 'chat.tool_call', data: { ...turn, tool_call } },
        { event: 'chat.tool_update', data: { ...turn, ...ids, status: 'in_progress' } },
        { event: 'chat.tool_result', data: { ...turn, ...tool_result } },
      ];
      for (const frame of frames) expect(validateChatEvent(frame, ctx)).toMatchObject(frame);
      const messages: ManagedAgentHistoryMessage[] = [
        { role: 'assistant', event_type: 'chat.tool_call', tool_call },
        { role: 'assistant', event_type: 'chat.tool_result', tool_result },
      ];
      expect(validateHistoryPage({ messages, totalPages: 1 }, ctx).messages).toEqual(messages);
    },
  );
  it.each(['', ' ', 'bad\nname', 'bad\0name', 'x'.repeat(257), 123])(
    'rejects malformed tool names %#',
    (name) => {
      expect(() =>
        validateChatEvent(
          {
            event: 'chat.tool_call',
            data: { ...turn, tool_call: { ...call, name } },
          },
          ctx,
        ),
      ).toThrow();
    },
  );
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
