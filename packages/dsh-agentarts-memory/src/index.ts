/**
 * @huaweicloud/dsh-agentarts-memory — AgentArts session persistence, log-event
 * memory extraction and long-term memory recall for DeepSeek Harness, in one
 * Cordis plugin.
 *
 * One stream, three capabilities:
 *
 * - **Session persistence** (always mounted): the DSH session event log is
 *   appended to AgentArts `/messages` under the bare DSH session id, with a
 *   `dsh/v1` codec marker, so the log survives restarts and can be forked.
 *   See `CODEC.md`.
 * - **Memory extraction** (`extract.*`, default off): rides the same session
 *   stream — eligible rows are written with `skip_extract: false` and the
 *   platform extracts long-term memories from the session log itself. There
 *   is deliberately no second reporting path and no separate extraction
 *   session namespace: the conversation is uploaded once.
 * - **Memory features** (`memory.*`, default on): the `huawei_memory_search`
 *   tool and three recall modes. `huawei_memory_save` is a no-op placeholder:
 *   memory writing will return on a dedicated memory interface, not the
 *   session message stream; recall searches the space's extracted memories.
 *
 * Deployment coordinates and platform identity are shared: one Space, one
 * endpoint, one API key (or IAM), one actor/assistant pair — read from the
 * environment first and the patch row second, and stamped on every Session
 * creation and message row of both layers.
 *
 * @module @huaweicloud/dsh-agentarts-memory
 */

import Schema from '@deepseek-ai/schemastery';

import { createActorResolver, effectiveActorId } from './memory/actor.js';
import { MemoryGateway } from './memory/gateway.js';
import { createLogger } from './memory/log.js';
import {
  checkReady,
  DEFAULT_ACTOR_ID,
  describeSwitches,
  resolveConfig,
  type RawMemoryConfig,
} from './memory/memory-config.js';
import { applyRecall } from './memory/recall.js';
import { TOOLS_PROMPT, applyTools } from './memory/tools.js';
import { DshSessionPersistence } from './persistence/session-persistence.js';
import { SessionJournal, EXTRACT_EVENT_TYPES } from './persistence/journal.js';
import { createDshCodec } from './persistence/message-codec.js';
import { AgentArtsMemoryClient, resolveMemoryEndpoint } from './shared/agentarts-memory-client.js';
import { CredentialProvider, MEMORY_API_KEY_ENV } from './shared/credential-provider.js';
import type {
  CommandDefinition,
  CommandRegistry,
  SystemPromptRegistry,
  ToolContext,
} from './types.js';

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-agentarts-memory';

/** The tool registry is the one service the memory features cannot work without. */
export const inject = ['tools'];

/** System-prompt section order for the tool guidance (tool guidance lives at 100–199). */
const PROMPT_ORDER = 106;

/** Environment variable overriding `extract.enabled`. */
const EXTRACT_ENABLED_ENV = 'DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED';
/** Environment variable overriding `extract.types`. */
const EXTRACT_TYPES_ENV = 'DSH_AGENTARTS_MEMORY_EXTRACT_TYPES';
const EXTRACT_TYPES_HELP = `extract.types must be a subset of ${EXTRACT_EVENT_TYPES.join(', ')}`;

/** Configuration accepted from the Cordis patch row. */
export interface DshConfig {
  endpoint?: string;
  spaceId?: string;
  authType?: 'API_KEY' | 'IAM';
  apiKey?: string;
  /** Platform actor id stamped on the Sessions and rows of both layers. */
  actorId?: string;
  /** Platform assistant id stamped on the Sessions and rows of both layers. */
  assistantId?: string;
  extract?: {
    enabled?: boolean;
    types?: string[];
  };
  memory?: RawMemoryConfig;
}

/**
 * Resolve the extraction options. The environment variables win with any
 * non-blank value. The enabled switch accepts true, false, 1 and 0
 * case-insensitively after trimming. The types list is comma-separated,
 * trimmed and de-duplicated; unknown entries fail startup. Each plugin
 * instance resolves and holds its own configuration.
 *
 * @param config - the row's `extract` object
 * @param env - environment source
 */
export function extractOptions(
  config: DshConfig['extract'] = {},
  env: Record<string, string | undefined> = process.env,
): { extractEnabled: boolean; extractTypes?: string[] } {
  const enabledRaw = env[EXTRACT_ENABLED_ENV]?.trim();
  let enabled: boolean;
  if (enabledRaw) {
    if (!/^(true|false|1|0)$/i.test(enabledRaw)) {
      throw new Error(`${EXTRACT_ENABLED_ENV} must be true, false, 1 or 0`);
    }
    enabled = /^(true|1)$/i.test(enabledRaw);
  } else {
    enabled = config?.enabled === true;
  }

  const typesRaw = env[EXTRACT_TYPES_ENV];
  let types: string[] | undefined;
  if (typesRaw !== undefined && typesRaw.trim() !== '') {
    const items = typesRaw.split(',').map((item) => {
      const trimmed = item.trim();
      if (!trimmed) {
        throw new Error(
          `${EXTRACT_TYPES_ENV} must be a comma-separated list of ${EXTRACT_EVENT_TYPES.join(', ')}`,
        );
      }
      return trimmed;
    });
    if (items.some((type) => !(EXTRACT_EVENT_TYPES as readonly string[]).includes(type))) {
      throw new Error(
        `${EXTRACT_TYPES_ENV} must be a comma-separated list of ${EXTRACT_EVENT_TYPES.join(', ')}`,
      );
    }
    types = [...new Set(items)];
  } else if (config?.types !== undefined) {
    const configured = config.types;
    if (
      !Array.isArray(configured) ||
      configured.some((type) => !(EXTRACT_EVENT_TYPES as readonly string[]).includes(type))
    ) {
      throw new Error(EXTRACT_TYPES_HELP);
    }
    types = [...new Set(configured)];
  }
  return { extractEnabled: enabled, ...(types !== undefined && { extractTypes: types }) };
}

export const Config = Schema.object({
  endpoint: Schema.string().description('AgentArts Memory data-plane endpoint.'),
  spaceId: Schema.string(),
  authType: Schema.union(['API_KEY', 'IAM'])
    .default('API_KEY')
    .description('AgentArts memory data-plane authentication.'),
  apiKey: Schema.string()
    .role('secret')
    .description(`AgentArts memory API key; defaults to ${MEMORY_API_KEY_ENV}.`),
  actorId: Schema.string().description(
    `Platform actor id stamped on Sessions and message rows; defaults to $AGENTARTS_MEMORY_USER_ID (${DEFAULT_ACTOR_ID}).`,
  ),
  assistantId: Schema.string().description(
    'Platform assistant id stamped on Sessions and message rows of both layers (default dsh).',
  ),
  extract: Schema.object({
    enabled: Schema.boolean()
      .default(false)
      .description(
        'Allow the memory service to extract memories from newly written session-log rows.',
      ),
    types: Schema.any().description(
      'Event types allowed to participate; defaults to all four; [] skips everything.',
    ),
  }).description('Session-log extraction toggle; the row rules live in EXTRACTION.md.'),
  memory: Schema.object({
    enabled: Schema.boolean()
      .default(true)
      .description('Master switch of the memory features (session persistence keeps running).'),
    timeoutMs: Schema.number(),
    rerank: Schema.boolean(),
    recall: Schema.object({
      mode: Schema.union(['auto', 'tool', 'off']).default('tool'),
      enabled: Schema.boolean(),
      timeoutMs: Schema.number(),
      topK: Schema.number(),
      minScore: Schema.number(),
      maxInjectTokens: Schema.number(),
      cacheMs: Schema.number(),
      minQueryChars: Schema.number(),
    }),
    tools: Schema.object({ enabled: Schema.boolean() }),
  }).default({}),
});

/**
 * Extra prompt text for `recall.mode: tool`: the model cannot see the memory
 * contents, so it has to be told the capability exists, otherwise it rarely
 * calls the search tool (the usual "has a tool but never uses it" failure).
 */
const RECALL_TOOL_HINT = [
  'A cross-session long-term memory (Huawei Cloud AgentArts) is available through huawei_memory_search.',
  'When the user refers to an earlier decision, something from a previous session, or an existing convention, search it first.',
].join(' ');

/**
 * The prompt section text: tool guidance, plus the availability hint when
 * recall is model-driven.
 *
 * @param config - resolved memory configuration
 */
function toolSectionText(config: { recall: { mode: string } }): string {
  return config.recall.mode === 'tool' ? `${RECALL_TOOL_HINT} ${TOOLS_PROMPT}` : TOOLS_PROMPT;
}

/**
 * Register the merged plugin.
 *
 * @param ctx - Cordis plugin context
 * @param config - the row's `config` from the bundle patch
 */
export async function apply(ctx: ToolContext, config: DshConfig = {}): Promise<void> {
  // ---- Shared deployment coordinates, platform identity, session persistence ----
  const spaceId = process.env.AGENTARTS_MEMORY_SPACE_ID?.trim() || config.spaceId?.trim();
  if (!spaceId) throw new Error('Set AGENTARTS_MEMORY_SPACE_ID for the AgentArts memory space');
  const endpoint = resolveMemoryEndpoint(
    process.env.AGENTARTS_MEMORY_DATA_ENDPOINT?.trim() || config.endpoint?.trim(),
  );
  if (config.authType === 'IAM' && endpoint.protocol !== 'https:') {
    throw new Error('AgentArts memory IAM authentication requires an HTTPS endpoint');
  }
  const credentialProvider = new CredentialProvider({
    authType: config.authType,
    apiKey: config.apiKey,
    allowLocalFallback: endpoint.protocol === 'http:',
  });
  const memory = new AgentArtsMemoryClient(endpoint, spaceId, credentialProvider);
  // The identity every Session creation and message row of both layers carries:
  // env first (the same export the memory features read), then the top-level
  // row, then the defaults. resolveConfig applies the same precedence to the
  // memory row below, so both layers always agree on one identity.
  const identity = {
    actorId:
      process.env.AGENTARTS_MEMORY_USER_ID?.trim() ||
      config.actorId?.trim() ||
      DEFAULT_ACTOR_ID,
    assistantId: config.assistantId?.trim() || 'dsh',
  };
  // Extraction rides the persistence stream: the same journal writes every
  // row, dropping skip_extract only where this instance's whitelist allows.
  const extract = extractOptions(config.extract);
  const journal = new SessionJournal(memory, createDshCodec(identity), extract);
  await ctx.plugin(DshSessionPersistence, journal);

  // ---- Memory features: tools, recall, status command ----
  const memoryRow = config.memory ?? {};
  applyMemoryFeatures(
    ctx,
    {
      ...memoryRow,
      // The shared coordinates and identity act as the memory features' local
      // fallback; the environment still wins whenever it is set.
      spaceId: memoryRow.spaceId ?? config.spaceId,
      endpoint: memoryRow.endpoint ?? config.endpoint,
      actorId: memoryRow.actorId ?? identity.actorId,
      assistantId: memoryRow.assistantId ?? identity.assistantId,
    },
    process.env,
    extract.extractEnabled,
  );
}

/**
 * Mount the memory features (tools, recall, status command) on a context.
 * Exported for the integration tests, which drive it directly with a resolved
 * configuration the way the former standalone plugin did; the merged `apply`
 * passes the `memory` row merged with the shared coordinates.
 *
 * @param ctx - Cordis plugin context
 * @param raw - raw (or already resolved) memory configuration
 * @param env - environment source
 * @param extractEnabled - whether session-log extraction is on, for the status display
 * @internal
 */
export function applyMemoryFeatures(
  ctx: ToolContext,
  raw: RawMemoryConfig,
  env: Record<string, string | undefined> = process.env,
  extractEnabled = false,
): void {
  const memoryConfig = resolveConfig(raw, env);
  const log = createLogger(ctx, name);

  // The master switch: when off, nothing of the memory features is registered.
  if (!memoryConfig.enabled) {
    log.info('memory features disabled (memory.enabled: false); session persistence keeps running');
    return;
  }

  const readiness = checkReady(memoryConfig, env);
  if (!readiness.ok) {
    // Unconfigured is a normal state for a freshly installed plugin: stay
    // mounted, register nothing that can fail, and say why in the log.
    log.info(`memory features inactive — ${readiness.reason}`);
  }

  // The gateway keeps no sockets or timers between calls — every request owns
  // its own AbortSignal — so there is nothing to dispose when the plugin unloads.
  const gateway = new MemoryGateway(memoryConfig, env);
  const actorFor = createActorResolver(ctx);

  if (memoryConfig.tools.enabled && readiness.ok) {
    applyTools(ctx, gateway, memoryConfig, actorFor);
    // Read the prompt registry without declaring a hard dependency on it, and
    // own the section with `ctx.effect` so unloading the plugin removes it.
    const systemPrompt =
      typeof ctx.get === 'function'
        ? (ctx.get('systemPrompt') as SystemPromptRegistry | undefined)
        : undefined;
    if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
      ctx.effect(
        () =>
          systemPrompt.section({
            name: 'tool:agentarts_memory',
            order: PROMPT_ORDER,
            text: toolSectionText(memoryConfig),
          }),
        `${name}: prompt section`,
      );
    }
  }

  // `tool` and `off` modes register no pre-step listener at all.
  if (memoryConfig.recall.mode === 'auto') {
    applyRecall(ctx, gateway, memoryConfig, readiness, actorFor);
  }

  applyStatusCommand(ctx, memoryConfig, readiness, gateway, actorFor, extractEnabled);
}

/**
 * The `/agentarts` slash command: switch status, and an ad-hoc search so the
 * cloud memory can be inspected without going through the model.
 *
 * @param ctx - Cordis plugin context
 * @param config - resolved memory configuration
 * @param readiness - activation readiness
 * @param gateway - cloud gateway
 * @param actorFor - session actor resolver
 * @param extractEnabled - whether session-log extraction is on
 */
function applyStatusCommand(
  ctx: ToolContext,
  config: ReturnType<typeof resolveConfig>,
  readiness: { ok: boolean; reason?: string },
  gateway: MemoryGateway,
  actorFor: (session: unknown) => string | null | undefined,
  extractEnabled: boolean,
): void {
  const reflect =
    ctx.reflect !== undefined && typeof ctx.reflect.get === 'function' ? ctx.reflect : undefined;
  const commands =
    (reflect === undefined
      ? undefined
      : (reflect.get('commands') as CommandRegistry | undefined)) ??
    (typeof ctx.get === 'function'
      ? (ctx.get('commands') as CommandRegistry | undefined)
      : undefined);
  if (commands === undefined || typeof commands.register !== 'function') return;

  const definition: CommandDefinition = {
    name: 'agentarts',
    description:
      'Show Huawei Cloud AgentArts memory status and capabilities, or "agentarts search <query>" to query it.',
    input: { hint: 'help | search <query>' },
    async handler(invocation) {
      const raw = String((invocation as { rawInput?: unknown })?.rawInput ?? '').trim();
      const actorOverride = actorFor(
        (invocation as { agent?: { session?: unknown } })?.agent?.session,
      );
      const actorId = effectiveActorId(actorOverride, config);

      if (raw === 'help' || raw === 'capabilities') {
        return { kind: 'success', text: describeCapabilities(config, readiness, extractEnabled) };
      }

      if (raw.startsWith('search ')) {
        const query = raw.slice('search '.length).trim();
        if (query === '') return { kind: 'error', text: 'usage: /agentarts search <query>' };
        try {
          if (actorId === null) {
            return {
              kind: 'error',
              text: 'memory actor is unavailable for this subagent session.',
            };
          }
          const hits = await gateway.search(query, {
            topK: config.recall.topK,
            timeoutMs: config.timeoutMs,
            // `actorId === null` returned above, so a null override cannot reach here.
            actorId: actorOverride ?? undefined,
          });
          if (hits.length === 0) return { kind: 'success', text: 'no matching memory.' };
          const lines = hits.map(
            (hit) => `- [${hit.score.toFixed(2)}] (${hit.strategyType || 'memory'}) ${hit.content}`,
          );
          return { kind: 'success', text: lines.join('\n') };
        } catch (error) {
          return { kind: 'error', text: error instanceof Error ? error.message : String(error) };
        }
      }

      const lines = [
        `switches: ${describeSwitches(config)}`,
        `space: ${config.spaceId === '' ? '(not set)' : config.spaceId} · region: ${config.region} · actor: ${actorId ?? '(unavailable)'}`,
        `status: ${readiness.ok ? 'ready' : `inactive — ${readiness.reason ?? 'not configured'}`}`,
        `endpoint: ${gateway.baseUrl}`,
        `extraction: ${extractEnabled ? 'on (from the session log; no separate reporting)' : 'off (rows are written with skip_extract)'}`,
        'help: /agentarts help — what this plugin can and cannot do',
      ];
      return { kind: 'success', text: lines.join('\n') };
    },
  };

  ctx.effect(() => {
    const dispose = commands.register(definition);
    return typeof dispose === 'function' ? dispose : () => {};
  }, `${name}: command`);
}

/**
 * Capability matrix for `/agentarts help`: what runs automatically, what the
 * agent can call, what the operator can do, and what the plugin deliberately
 * does not do. Rendered from the current switches so it never claims a
 * capability that is turned off.
 *
 * @param config - resolved memory configuration
 * @param readiness - activation readiness
 * @param extractEnabled - whether session-log extraction is on
 */
function describeCapabilities(
  config: ReturnType<typeof resolveConfig>,
  readiness: { ok: boolean; reason?: string },
  extractEnabled: boolean,
): string {
  const tools = config.tools.enabled ? 'on' : 'off';

  const recallLines = {
    auto: [
      'automatic',
      "  · recall: before each turn's first step, search cloud memory with the user text and prepend the best hits with their scores",
      '  · the same memory is not injected twice within one agent session; hits below minScore or over the token budget are dropped',
    ],
    tool: [
      'automatic',
      '  · recall is model-driven: nothing is injected; the agent is told the memory exists and decides when to call huawei_memory_search',
    ],
    off: ['automatic', '  · recall is off: nothing is injected and the model gets no memory hint'],
  }[config.recall.mode];

  return [
    'dsh-agentarts-memory — what this plugin can do',
    '  · session persistence: DSH session events are appended to AgentArts messages under the bare session id',
    `  · memory extraction (${extractEnabled ? 'on' : 'off'}): rides the session log — eligible rows carry skip_extract=false,`,
    '    and the platform extracts memories from that one stream; the conversation is never re-reported',
    ...recallLines,
    '  · every cloud failure of the memory features degrades silently (recall skips); a conversation is never blocked',
    '  · huawei_memory_save is a no-op placeholder in this build — memory writing will return on a dedicated interface',
    '',
    `agent tools (${tools})`,
    '  · huawei_memory_search(query, top_k?, strategy_type?) — semantic search over the space',
    '  · huawei_memory_save(content) — no-op placeholder: acknowledges the fact, stores nothing',
    '',
    'you can do',
    '  · /agentarts                 status: switches, space, region, actor, endpoint, extraction, readiness',
    '  · /agentarts search <query>  query cloud memory directly, without the model',
    '  · /agentarts help            this list',
    '',
    'not provided',
    '  · no citation back to the source events behind a memory',
    '  · no control over platform-side merge/dedup (that is the extraction strategy)',
    '  · no delete tool (the API supports it, it is not exposed)',
    '  · not a live data source: it stores distilled facts, not current data',
    '',
    `current: recall ${config.recall.mode} · tools ${tools} · extraction ${extractEnabled ? 'on' : 'off'} · status: ${readiness.ok ? 'ready' : `inactive — ${readiness.reason ?? 'not configured'}`}`,
  ].join('\n');
}
