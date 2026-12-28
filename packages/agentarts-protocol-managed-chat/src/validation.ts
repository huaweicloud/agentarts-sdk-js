import { posix } from 'node:path';
import { z } from 'zod';
import { ProtocolHttpError } from '@huaweicloud/agentarts-sdk/sdk/runtime';
import { isPlaygroundPluginUrl } from '@huaweicloud/agentarts-sdk/sdk/service';
import type {
  ManagedAgentChatRequest,
  ManagedAgentInterruptIntent,
  ManagedAgentInterruptResponse,
  ManagedAgentPlaygroundRequest,
} from '@huaweicloud/agentarts-sdk/sdk/service';
import type {
  ManagedChatContext,
  ManagedChatHistoryPage,
  ManagedChatWireEvent,
} from './contract.js';

function checked<T>(schema: z.ZodType<T>, value: unknown, label: string, status: 400 | 500): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  // Report a field path, never a prompt, credential or callback exception.
  const path = result.error.issues[0]?.path.join('.');
  throw new ProtocolHttpError(
    status,
    status === 400 ? 'invalid_request' : 'invalid_callback_result',
    `Invalid ${label}${path ? ` at ${path}` : ''}`,
  );
}

const shortId = z.string().min(1).max(128);
const frameId = z
  .string()
  .max(128)
  .regex(/^[^\r\n\u0000]*$/u);
// Legacy adapters also use the pause ID as the turn ID in server-generated SSE frames.
const nonemptyFrameId = frameId.min(1);
export function validateResumedTurnId(value: unknown): string {
  return checked(nonemptyFrameId, value, 'resumed turn ID', 500);
}
const intent = z.enum(['cancel', 'supplement', 'pause', 'resume']);
const source = z.enum(['permission_interrupt', 'confirm_interrupt', 'ask_user_interrupt']);
const longText = z.string().max(1048576);
const unique = (items: string[]) => new Set(items).size === items.length;
const answer = z.object({
  selected_options: z.array(z.string().min(1).max(512)).max(50).refine(unique),
  custom_input: longText.optional(),
});
const projectDir = z
  .string()
  .max(1000)
  .refine(
    (path) =>
      path.startsWith('/') &&
      posix.resolve('/', path) !== '/' &&
      !/[\x00\n\r;|&$\\!{}`]/u.test(path),
  );
const start = z.object({
  query: longText,
  skills: z.array(z.string().min(1).max(64)).max(50).refine(unique).optional(),
  project_dir: projectDir.optional(),
});
// The contract accepts any 8-4-4-4-12 hex identifier, including non-RFC version/variant bits.
const configId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
const credentialProviderName = shortId.regex(/^[a-zA-Z0-9_-]+$/u);
const serviceUrl = z.string().min(8).max(2048);
const httpsUrl = /^https:\/\/.+/u;
const toolEndpoint = serviceUrl.regex(httpsUrl);
const model = z.object({
  name: shortId,
  base_url: serviceUrl,
  credential_provider_name: credentialProviderName.optional(),
});
const modelConfig = z.discriminatedUnion('use_model_proxy', [
  model.extend({
    use_model_proxy: z.literal(false).optional(),
    credential_provider_type: z.never().optional(),
  }),
  model.extend({
    use_model_proxy: z.literal(true),
    credential_provider_type: z.literal('api_key').optional(),
  }),
]);
// Reject obsolete overrides explicitly instead of silently starting a different debug turn.
const removedField = z.never().optional();
const archiveUrl = z.string().min(8).max(16383).regex(httpsUrl);
const archive = z.object({
  obs_url: archiveUrl,
  name: shortId,
  description: z.string().max(4096).optional(),
});
const skillConfig = z.object({
  obs: archive,
  skill_id: removedField,
  skill_name: removedField,
  description: removedField,
  version: removedField,
});
const pluginConfig = archive.extend({
  obs_url: archiveUrl.refine(isPlaygroundPluginUrl),
  id: shortId.optional(),
  type: shortId.optional(),
});
const mcpConfig = z.object({
  id: configId,
  name: z.string().regex(/^[a-z][a-z0-9-]{0,38}[a-z0-9]$/u),
  endpoint: toolEndpoint,
  auth_type: z.literal('api_key').optional(),
  credential_provider_name: credentialProviderName.optional(),
  auth_location: z.literal('header').optional(),
  auth_param_name: z.literal('Authorization').optional(),
  protocol_type: z.literal('mcp').optional(),
  protocol_configuration: z.record(z.string(), z.unknown()).optional(),
});
const toolConfig = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/u),
  endpoint: toolEndpoint,
  credential_provider_name: credentialProviderName.optional(),
});
const countLimit = z.int().nonnegative();
const playgroundLimits = z.strictObject({
  maxSkills: countLimit.default(50),
  maxPlugins: countLimit.default(10),
  maxMcpServers: countLimit.default(50),
  maxAllowedTools: countLimit.default(100),
});

export type PlaygroundLimits = z.input<typeof playgroundLimits>;

/** Compile a per-host parser once, independent of other deployments and the request body. */
export function createPlaygroundRequestParser(limits: PlaygroundLimits = {}) {
  const { maxSkills, maxPlugins, maxMcpServers, maxAllowedTools } = playgroundLimits.parse(limits);
  const schema = z.object({
    query: longText.min(1),
    system_prompt: z.string().max(32768).optional(),
    allowed_tools: z.array(shortId).max(maxAllowedTools).optional(),
    skills: z.array(skillConfig).max(maxSkills).optional(),
    plugins: z.array(pluginConfig).max(maxPlugins).optional(),
    model_config: modelConfig.optional(),
    tools: z
      .object({
        mcp_config: z.array(mcpConfig).max(maxMcpServers).optional(),
        browser: toolConfig.optional(),
        code_interpreter: toolConfig.optional(),
        mcp: removedField,
      })
      .optional(),
    project_dir: removedField,
    model: removedField,
    memory: removedField,
  });
  return (value: unknown): ManagedAgentPlaygroundRequest =>
    parseStartRequest(schema, value, 'playground request');
}

export const parsePlaygroundRequest = createPlaygroundRequestParser();

const resume = z.discriminatedUnion('status', [
  z.object({
    request_id: nonemptyFrameId,
    source,
    status: z.literal('answered'),
    answers: z.tuple([answer], answer).refine((items) => items.length <= 4),
  }),
  z.object({
    request_id: nonemptyFrameId,
    source,
    status: z.literal('skipped'),
    answers: z.tuple([]).optional(),
  }),
]);

function parseStartRequest<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  if (
    typeof value === 'object' &&
    value !== null &&
    'query' in value &&
    ('request_id' in value || 'source' in value || 'status' in value || 'answers' in value)
  ) {
    throw new ProtocolHttpError(400, 'invalid_request', 'Cannot mix start and answer fields');
  }
  return checked(schema, value, label, 400);
}

export function parseChatRequest(value: unknown): ManagedAgentChatRequest {
  if (typeof value === 'object' && value !== null && 'query' in value) {
    return parseStartRequest(start, value, 'chat request');
  }
  return checked(resume, value, 'question answer', 400);
}

export function parseInterruptRequest(value: unknown) {
  return checked(
    z.object({ intent: intent.default('cancel') }),
    value === undefined ? {} : value,
    'interrupt request',
    400,
  );
}

const pageIndex = z.int().min(1).max(10000);
export function parsePageIndex(value: unknown): number {
  if (value === undefined) return 1;
  const page = typeof value === 'string' && /^[0-9]+$/u.test(value) ? Number(value) : value;
  return checked(pageIndex, page, 'page_idx', 400);
}

const sessionId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/u);
const turn = { session_id: sessionId, request_id: shortId };
const question = z.object({
  question: z.string().min(1).max(4096),
  header: z.string().max(256).optional(),
  multi_select: z.boolean().optional(),
  options: z
    .array(
      z.object({ label: z.string().min(1).max(256), description: z.string().max(4096).optional() }),
    )
    .max(4)
    .optional(),
});
// MCP and plugin tools are named at runtime. This validates event identifiers, not execution rights.
const toolName = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s\p{Cc}]+$/u);
// ToolCallArguments explicitly includes a generic JSON object alongside the built-in shapes.
const toolArgs = z.record(z.string(), z.json());
const toolCall = z.object({
  name: toolName,
  tool_call_id: shortId,
  arguments: toolArgs.optional(),
  display_name: z.string().max(256).optional(),
});
const toolResult = z.object({
  result: z.string().max(4096),
  tool_name: toolName,
  tool_call_id: shortId,
});
const count = z.int().min(0).max(1000000);
const percent = z.number().min(0).max(100);
const latency = z.number().min(0).max(600000);
const counts = {
  input_tokens: count,
  output_tokens: count,
  total_tokens: count,
  cache_tokens: count.optional(),
};
const usage = z.object({
  ...counts,
  cache_hit_rate: z
    .string()
    .max(10)
    .regex(/^[0-9]+(\.[0-9]+)?%$/u)
    .optional(),
  total_cost: z.number().optional(),
});
const metadata = z.object({
  usage_metadata: z.object({
    ...counts,
    model_name: z.string().max(128),
    code: count.optional(),
    err_msg: z.string().max(4096).optional(),
    cache_read_tokens: count.optional(),
    cache_miss_tokens: count.nullish(),
    cache_write_tokens: count.nullish(),
    cache_source: z.literal('provider_usage').optional(),
    cache_authoritative: z.boolean().optional(),
    cache_status: z.enum(['observed', 'estimated', 'none']).optional(),
    reasoning_tokens: count.optional(),
    total_latency: latency.optional(),
    input_cost: z.number().optional(),
    output_cost: z.number().optional(),
    total_cost: z.number().optional(),
  }),
  total_latency_ms: latency,
  ttft_ms: latency,
  tpot_ms: latency,
  result_type: z.enum(['answer', 'text', 'interrupt']),
});
const interruptResult = z.object({
  event_type: z.literal('chat.interrupt_result'),
  intent,
  success: z.boolean(),
  message: z.string().max(4096),
});
const interruptResponse = z.object({
  request_id: shortId,
  ok: z.boolean(),
  data: z.object({ result: interruptResult.extend({ message: z.string().max(512) }) }).optional(),
});
export function validateInterruptResponse(
  value: unknown,
  requestedIntent: ManagedAgentInterruptIntent,
): ManagedAgentInterruptResponse {
  const response = checked(interruptResponse, value, 'interrupt result', 500);
  if (response.data && response.data.result.intent !== requestedIntent) {
    throw new ProtocolHttpError(
      500,
      'invalid_callback_result',
      'Callback returned a different interrupt intent',
    );
  }
  return response;
}

const chunk = z.string().max(2048);
const textData = z.object({ ...turn, content: chunk });
const eventData = {
  keepalive: z.object(turn),
  'chat.delta': textData,
  'chat.reasoning': textData,
  'chat.final': z.object({
    ...turn,
    content: chunk.optional(),
    is_complete: z.literal(true).optional(),
    final_mode: z.enum(['patch_segment', 'replace_turn', 'append']).optional(),
  }),
  'chat.error': z.object({ ...turn, error: z.string().max(4096).optional() }),
  'chat.tool_call': z.object({ ...turn, tool_call: toolCall }),
  'chat.tool_update': z.object({
    ...turn,
    tool_name: toolName,
    tool_call_id: shortId,
    status: z.enum(['in_progress', 'error']),
    arguments: toolArgs.optional(),
  }),
  'chat.tool_result': z.object({
    session_id: sessionId.optional(),
    request_id: shortId.optional(),
    result: z.string().min(1).max(4096),
    tool_name: toolName.optional(),
    tool_call_id: shortId.optional(),
  }),
  'chat.processing_status': z.object({
    ...turn,
    is_processing: z.boolean().optional(),
    is_complete: z.boolean().optional(),
  }),
  'chat.usage_metadata': z.object({ ...turn, metadata }),
  'chat.usage_summary': z.object({
    ...turn,
    usage,
    model: z.string().max(128).optional(),
    usage_percent: percent.optional(),
    context_window_tokens: count.optional(),
  }),
  'context.usage': z.object({
    session_id: sessionId,
    request_id: shortId.optional(),
    rate: percent,
    context_max: count,
    tokens_used: count,
  }),
  'chat.interrupt_result': interruptResult,
  'chat.ask_user_question': z.object({
    request_id: nonemptyFrameId,
    session_id: sessionId.optional(),
    questions: z.array(question).min(1).max(4),
    source,
  }),
  'chat.invocation_paused': z.object({
    ...turn,
    request_id: nonemptyFrameId,
    event_type: z.literal('chat.invocation_paused'),
    awaiting_user_input: z.literal(true),
  }),
} satisfies Record<ManagedChatWireEvent['event'], z.ZodType>;

// For these payloads event_type is required in the OpenAPI schema even when the
// published example omits it. Other payloads may omit their inner discriminator.
const requiredDiscriminator = new Set<ManagedChatWireEvent['event']>([
  'chat.error',
  'chat.tool_call',
  'chat.tool_update',
  'chat.processing_status',
  'chat.usage_metadata',
  'chat.usage_summary',
  'context.usage',
  'chat.interrupt_result',
  'chat.invocation_paused',
]);

const envelope = z.object({
  id: frameId.optional(),
  event: z.enum(Object.keys(eventData) as (keyof typeof eventData)[]),
  data: z.looseObject({
    event_type: z.string().optional(),
    session_id: sessionId.optional(),
    request_id: shortId.optional(),
  }),
});

function ensureSession(session: string | undefined, ctx: ManagedChatContext): void {
  if (session !== undefined && session !== ctx.sessionId) {
    throw new ProtocolHttpError(
      500,
      'invalid_callback_result',
      'Callback returned a different session',
    );
  }
}

export function validateChatEvent(value: unknown, ctx: ManagedChatContext): ManagedChatWireEvent {
  const frame = checked(envelope, value, 'chat event', 500);
  ensureSession(frame.data.session_id, ctx);
  const carriesPauseId =
    frame.event === 'chat.ask_user_question' || frame.event === 'chat.invocation_paused';
  if (
    (frame.id && frame.id !== ctx.requestId) ||
    (!carriesPauseId &&
      frame.data.request_id !== undefined &&
      frame.data.request_id !== ctx.requestId)
  ) {
    throw new ProtocolHttpError(
      500,
      'invalid_callback_result',
      'Callback returned a different request ID',
    );
  }
  const innerType = frame.event === 'context.usage' ? 'chat.usage' : frame.event;
  if (frame.data.event_type !== undefined && frame.data.event_type !== innerType) {
    throw new ProtocolHttpError(500, 'invalid_callback_result', 'Conflicting chat event types');
  }
  if (requiredDiscriminator.has(frame.event)) frame.data.event_type = innerType;
  if (frame.event === 'context.usage') frame.data.request_id ??= ctx.requestId;
  checked<unknown>(eventData[frame.event], frame.data, frame.event, 500);
  // The outer event selects the data schema. Keep the original payload's extension fields.
  return frame as ManagedChatWireEvent;
}

const historyFields = {
  id: shortId.optional(),
  request_id: shortId.optional(),
  session_id: sessionId.optional(),
  timestamp: z.int().min(0).max(2147483647).optional(),
  mode: z.string().optional(),
};
const assistant = {
  ...historyFields,
  role: z.literal('assistant'),
  content: z.string().max(128).optional(),
};
const historyMessage = z.union([
  z.object({ ...historyFields, role: z.literal('user'), content: longText }),
  z.object({
    ...assistant,
    content: longText.optional(),
    event_type: z.enum(['chat.final', 'chat.error', 'chat.interrupt_result']).optional(),
    error: z.string().max(4096).optional(),
    reasoning_content: longText.optional(),
  }),
  z.object({
    ...assistant,
    event_type: z.literal('chat.tool_call'),
    tool_call: toolCall.optional(),
  }),
  z.object({
    ...assistant,
    event_type: z.literal('chat.tool_result'),
    tool_result: toolResult.optional(),
    tool_call_id: shortId.optional(),
  }),
  z.object({
    ...assistant,
    event_type: z.literal('chat.ask_user_question'),
    questions: z.array(question).max(4).optional(),
    source: source.optional(),
  }),
  z.object({
    ...assistant,
    event_type: z.enum(['chat.usage_summary', 'chat.usage_metadata']),
    usage: usage.optional(),
  }),
]);
const historyPage = z.object({ messages: z.array(historyMessage).max(50), totalPages: pageIndex });

export function validateHistoryPage(
  value: unknown,
  ctx: ManagedChatContext,
): ManagedChatHistoryPage {
  const page = checked(historyPage, value, 'history page', 500);
  for (const message of page.messages) ensureSession(message.session_id, ctx);
  return page;
}
