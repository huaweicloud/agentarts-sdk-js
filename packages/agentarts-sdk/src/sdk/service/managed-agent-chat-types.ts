/** Wire types for the Managed Agent data-plane chat APIs. */
export type ManagedAgentQuestionSource =
  'permission_interrupt' | 'confirm_interrupt' | 'ask_user_interrupt';

export interface ManagedAgentAnswer {
  selected_options: string[];
  custom_input?: string;
}

export interface ManagedAgentStartChatRequest {
  query: string;
  skills?: string[];
  project_dir?: string;
  request_id?: never;
}

/** Use the request_id and source received with chat.ask_user_question. */
export type ManagedAgentResumeChatRequest = {
  request_id: string;
  source: ManagedAgentQuestionSource;
  query?: never;
} & (
  | { status: 'answered'; answers: [ManagedAgentAnswer, ...ManagedAgentAnswer[]] }
  | { status: 'skipped'; answers?: [] }
);

export type ManagedAgentChatRequest = ManagedAgentStartChatRequest | ManagedAgentResumeChatRequest;

export interface ManagedAgentPlaygroundPlugin {
  /** Direct HTTPS object URL without a signature or credentials. */
  obs_url: string;
  /** Actual plugin package name. */
  name: string;
  id?: string;
  description?: string;
  /** Optional open string retained for clients that specify a plugin category. */
  type?: string;
}

export interface ManagedAgentPlaygroundSkill {
  obs: {
    /** Time-limited HTTPS download URL for the skill archive. */
    obs_url: string;
    name: string;
    description?: string;
  };
}

export type ManagedAgentPlaygroundModelConfig = {
  name: string;
  base_url: string;
  credential_provider_name?: string;
} & (
  | { use_model_proxy?: false; credential_provider_type?: never }
  | { use_model_proxy: true; credential_provider_type?: 'api_key' }
);

export interface ManagedAgentPlaygroundToolConfig {
  name: string;
  endpoint: string;
  credential_provider_name?: string;
}

export interface ManagedAgentPlaygroundMcpConfig extends ManagedAgentPlaygroundToolConfig {
  id: string;
  auth_type?: 'api_key';
  auth_location?: 'header';
  auth_param_name?: 'Authorization';
  protocol_type?: 'mcp';
  protocol_configuration?: Record<string, unknown>;
}

/** Configuration supplied for one Playground turn. Omitted fields use runtime defaults. */
export interface ManagedAgentPlaygroundRequest {
  query: string;
  system_prompt?: string;
  allowed_tools?: string[];
  skills?: ManagedAgentPlaygroundSkill[];
  plugins?: ManagedAgentPlaygroundPlugin[];
  model_config?: ManagedAgentPlaygroundModelConfig;
  tools?: {
    mcp_config?: ManagedAgentPlaygroundMcpConfig[];
    browser?: ManagedAgentPlaygroundToolConfig;
    code_interpreter?: ManagedAgentPlaygroundToolConfig;
  };
}

export type ManagedAgentInterruptIntent = 'cancel' | 'supplement' | 'pause' | 'resume';

export interface ManagedAgentInterruptRequest {
  /** Defaults to cancel. Pause and resume operate on the existing chat stream. */
  intent?: ManagedAgentInterruptIntent;
}

export interface ManagedAgentInterruptResult {
  event_type: 'chat.interrupt_result';
  intent: ManagedAgentInterruptIntent;
  success: boolean;
  message: string;
}

export interface ManagedAgentInterruptResponse {
  request_id: string;
  ok: boolean;
  data?: { result: ManagedAgentInterruptResult };
}

/** JSON body returned for documented HTTP failures before a stream is established. */
export interface ManagedAgentChatErrorResponse {
  error_code?: string;
  error_msg?: string;
  code?: 401 | 404 | 500;
  message?: string;
}

export interface ManagedAgentQuestion {
  question: string;
  header?: string;
  multi_select?: boolean;
  options?: { label: string; description?: string }[];
}

/** Arguments of the built-in tools. The service also accepts dynamic argument objects. */
interface BuiltInToolArguments {
  bash: { command: string; timeout?: number; description?: string };
  read_file: { file_path: string; offset?: number; limit?: number };
  write_file: { file_path: string; content: string };
  edit_file: { file_path: string; old_string: string; new_string: string; replace_all?: boolean };
  glob: { pattern: string; path?: string };
  list_files: { path: string; show_hidden?: boolean };
  grep: {
    pattern: string;
    path?: string;
    output_mode?: 'content' | 'files_with_matches' | 'count';
  };
}

// Preserve built-in completions while allowing names supplied by MCP servers and plugins.
export type ManagedAgentToolName = keyof BuiltInToolArguments | (string & {});
export type ManagedAgentToolArguments =
  BuiltInToolArguments[keyof BuiltInToolArguments] | Record<string, unknown>;

export interface ManagedAgentToolCall {
  name: ManagedAgentToolName;
  tool_call_id: string;
  arguments?: ManagedAgentToolArguments;
  display_name?: string;
}

export interface ManagedAgentToolResult {
  tool_name: ManagedAgentToolName;
  tool_call_id: string;
  result: string;
}

interface TokenCounts {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_tokens?: number;
}

export interface ManagedAgentUsageSummary extends TokenCounts {
  cache_hit_rate?: string;
  total_cost?: number;
}

export interface ManagedAgentUsageMetadata extends TokenCounts {
  model_name: string;
  code?: number;
  err_msg?: string;
  cache_read_tokens?: number;
  cache_miss_tokens?: number | null;
  cache_write_tokens?: number | null;
  cache_source?: 'provider_usage';
  cache_authoritative?: boolean;
  cache_status?: 'observed' | 'estimated' | 'none';
  reasoning_tokens?: number;
  total_latency?: number;
  input_cost?: number;
  output_cost?: number;
  total_cost?: number;
}

interface Turn {
  session_id: string;
  request_id: string;
}

interface StreamAccepted {
  accepted: boolean;
  session_id: string;
}

/** SSE examples omit the duplicate event_type inside data. Use the outer event for dispatch. */
interface ChatPayloads {
  'web.response': StreamAccepted;
  keepalive: Turn;
  'chat.delta': Turn & { content: string };
  'chat.reasoning': Turn & { content: string };
  'chat.final': Turn & {
    content?: string;
    is_complete?: true;
    final_mode?: 'patch_segment' | 'replace_turn' | 'append';
  };
  'chat.error': Turn & { error?: string };
  'chat.tool_call': Turn & { tool_call: ManagedAgentToolCall };
  'chat.tool_update': Turn & {
    tool_name: ManagedAgentToolName;
    tool_call_id: string;
    status: 'in_progress' | 'error';
    arguments?: ManagedAgentToolArguments;
  };
  'chat.tool_result': Partial<Turn> & {
    result: string;
    tool_name?: ManagedAgentToolName;
    tool_call_id?: string;
  };
  'chat.processing_status': Turn & { is_processing?: boolean; is_complete?: boolean };
  'chat.usage_metadata': Turn & {
    metadata: {
      usage_metadata: ManagedAgentUsageMetadata;
      total_latency_ms: number;
      ttft_ms: number;
      tpot_ms: number;
      result_type: 'answer' | 'text' | 'interrupt';
    };
  };
  'chat.usage_summary': Turn & {
    usage: ManagedAgentUsageSummary;
    model?: string;
    usage_percent?: number;
    context_window_tokens?: number;
  };
  'context.usage': {
    session_id: string;
    request_id?: string;
    rate: number;
    context_max: number;
    tokens_used: number;
  };
  'chat.interrupt_result': ManagedAgentInterruptResult;
  'chat.ask_user_question': {
    request_id: string;
    session_id?: string;
    questions: ManagedAgentQuestion[];
    source: ManagedAgentQuestionSource;
  };
  'chat.invocation_paused': Turn & {
    awaiting_user_input: true;
    event_type: 'chat.invocation_paused';
  };
}

type StreamEvent<Name extends string, Data> = { id?: string; event: Name; data: Data };

/** Parsed chat stream, including the gateway's initial web.response frame. */
export type ManagedAgentChatEvent = {
  [Name in keyof ChatPayloads]: StreamEvent<
    Name,
    ChatPayloads[Name] & {
      // The context.usage frame's payload schema calls its inner event_type chat.usage.
      event_type?: Name extends 'context.usage' ? 'chat.usage' : Name;
    }
  >;
}[keyof ChatPayloads];

interface HistoryFields {
  id?: string;
  request_id?: string;
  session_id?: string;
  /** Unix timestamp in seconds. */
  timestamp?: number;
  mode?: string;
}

export type ManagedAgentHistoryMessage = HistoryFields &
  (
    | { role: 'user'; content: string }
    | ({ role: 'assistant'; content?: string } & (
        | {
            event_type?: 'chat.final' | 'chat.error' | 'chat.interrupt_result';
            error?: string;
            reasoning_content?: string;
          }
        | { event_type: 'chat.tool_call'; tool_call?: ManagedAgentToolCall }
        | {
            event_type: 'chat.tool_result';
            tool_result?: ManagedAgentToolResult;
            tool_call_id?: string;
          }
        | {
            event_type: 'chat.ask_user_question';
            questions?: ManagedAgentQuestion[];
            source?: ManagedAgentQuestionSource;
          }
        | {
            event_type: 'chat.usage_summary' | 'chat.usage_metadata';
            usage?: ManagedAgentUsageSummary;
          }
      ))
  );

/** History arrives newest first. The final history.message can carry status alone. */
export type ManagedAgentHistoryEvent =
  | StreamEvent<'web.response', StreamAccepted>
  | StreamEvent<
      'history.message',
      {
        session_id: string;
        message?: ManagedAgentHistoryMessage;
        total_pages?: number;
        page_idx?: number;
        status?: 'done';
        event_type?: 'history.message';
        request_id?: string;
      }
    >;
