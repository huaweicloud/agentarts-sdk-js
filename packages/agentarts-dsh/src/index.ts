/**
 * @huaweicloud/agentarts-dsh — AgentArts session persistence plus long-term
 * memory for DeepSeek Harness, in one Cordis plugin.
 *
 * Merged from two former plugins that can share one Space safely:
 *
 * - **Session persistence** (always mounted by this plugin): the DSH session
 *   event log is appended to AgentArts `/messages` under the bare DSH session
 *   id, with `skip_extract: true` rows and a `dsh/v1` codec marker, so the log
 *   survives restarts and can be forked. See `CODEC.md`.
 * - **Memory features** (switchable via `memory.*`): `huawei_memory_search` /
 *   `huawei_memory_save` tools, three recall modes and post-session capture.
 *   These write into their own cloud Session namespace
 *   (`<sessionIdPrefix><dsh session id>`, default `memory-`) with
 *   `is_force_extract: true` rows, so the two message streams never mix.
 *
 * Deployment coordinates are shared: one Space, one endpoint, one API key (or
 * IAM), read from the environment first and the patch row second.
 *
 * @module @huaweicloud/agentarts-dsh
 */

import Schema from '@deepseek-ai/schemastery';

import { createActorResolver, effectiveActorId } from './memory/actor.js';
import { applyCapture } from './memory/capture.js';
import { MemoryGateway } from './memory/gateway.js';
import { createLogger } from './memory/log.js';
import { checkReady, describeSwitches, resolveConfig, type RawMemoryConfig } from './memory/memory-config.js';
import { applyRecall } from './memory/recall.js';
import { TOOLS_PROMPT, applyTools } from './memory/tools.js';
import { DshSessionPersistence } from './persistence/session-persistence.js';
import { SessionJournal } from './persistence/journal.js';
import { dshCodec } from './persistence/message-codec.js';
import { AgentArtsMemoryClient, resolveMemoryEndpoint } from './shared/agentarts-memory-client.js';
import { CredentialProvider, MEMORY_API_KEY_ENV } from './shared/credential-provider.js';
import type { CommandDefinition, CommandRegistry, SystemPromptRegistry, ToolContext } from './types.js';

/** Cordis plugin name used by loader diagnostics. */
export const name = 'agentarts-dsh';

/** The tool registry is the one service the memory features cannot work without. */
export const inject = ['tools'];

/** System-prompt section order for the tool guidance (tool guidance lives at 100–199). */
const PROMPT_ORDER = 106;

/** Configuration accepted from the Cordis patch row. */
export interface DshConfig {
  endpoint?: string;
  spaceId?: string;
  authType?: 'API_KEY' | 'IAM';
  apiKey?: string;
  memory?: RawMemoryConfig;
}

export const Config = Schema.object({
  endpoint: Schema.string().description('AgentArts Memory data-plane endpoint.'),
  spaceId: Schema.string(),
  authType: Schema.union(['API_KEY', 'IAM']).default('API_KEY').description('AgentArts memory data-plane authentication.'),
  apiKey: Schema.string().role('secret').description(`AgentArts memory API key; defaults to ${MEMORY_API_KEY_ENV}.`),
  memory: Schema.object({
    enabled: Schema.boolean().default(true).description('Master switch of the memory features (session persistence keeps running).'),
    actorId: Schema.string(),
    assistantId: Schema.string(),
    sessionIdPrefix: Schema.string(),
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
    capture: Schema.object({ enabled: Schema.boolean(), maxMessages: Schema.number() }),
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
  // ---- Shared deployment coordinates and the session persistence layer ----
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
  await ctx.plugin(DshSessionPersistence, new SessionJournal(memory, dshCodec));

  // ---- Memory features: tools, recall, capture, status command ----
  const memoryRow = config.memory ?? {};
  applyMemoryFeatures(
    ctx,
    {
      ...memoryRow,
      // The shared coordinates act as the memory features' local fallback;
      // the environment still wins whenever it is set.
      spaceId: memoryRow.spaceId ?? config.spaceId,
      endpoint: memoryRow.endpoint ?? config.endpoint,
    },
    process.env,
  );
}

/**
 * Mount the memory features (tools, recall, capture, status command) on a
 * context. Exported for the integration tests, which drive it directly with a
 * resolved configuration the way the former standalone plugin did; the merged
 * `apply` passes the `memory` row merged with the shared coordinates.
 *
 * @param ctx - Cordis plugin context
 * @param raw - raw (or already resolved) memory configuration
 * @param env - environment source
 * @internal
 */
export function applyMemoryFeatures(
  ctx: ToolContext,
  raw: RawMemoryConfig,
  env: Record<string, string | undefined> = process.env,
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
      typeof ctx.get === 'function' ? (ctx.get('systemPrompt') as SystemPromptRegistry | undefined) : undefined;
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

  if (memoryConfig.capture.enabled) {
    applyCapture(ctx, gateway, memoryConfig, readiness, log, actorFor);
  }

  applyStatusCommand(ctx, memoryConfig, readiness, gateway, actorFor);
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
 */
function applyStatusCommand(
  ctx: ToolContext,
  config: ReturnType<typeof resolveConfig>,
  readiness: { ok: boolean; reason?: string },
  gateway: MemoryGateway,
  actorFor: (session: unknown) => string | null | undefined,
): void {
  const reflect = ctx.reflect !== undefined && typeof ctx.reflect.get === 'function' ? ctx.reflect : undefined;
  const commands =
    (reflect === undefined ? undefined : (reflect.get('commands') as CommandRegistry | undefined)) ??
    (typeof ctx.get === 'function' ? (ctx.get('commands') as CommandRegistry | undefined) : undefined);
  if (commands === undefined || typeof commands.register !== 'function') return;

  const definition: CommandDefinition = {
    name: 'agentarts',
    description:
      'Show Huawei Cloud AgentArts memory status and capabilities, or "agentarts search <query>" to query it.',
    input: { hint: 'help | search <query>' },
    async handler(invocation) {
      const raw = String((invocation as { rawInput?: unknown })?.rawInput ?? '').trim();
      const actorOverride = actorFor((invocation as { agent?: { session?: unknown } })?.agent?.session);
      const actorId = effectiveActorId(actorOverride, config);

      if (raw === 'help' || raw === 'capabilities') {
        return { kind: 'success', text: describeCapabilities(config, readiness) };
      }

      if (raw.startsWith('search ')) {
        const query = raw.slice('search '.length).trim();
        if (query === '') return { kind: 'error', text: 'usage: /agentarts search <query>' };
        try {
          if (actorId === null) {
            return { kind: 'error', text: 'memory actor is unavailable for this subagent session.' };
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
        `session namespace: ${config.sessionIdPrefix}<dsh-session-id> (persistence uses the bare id)`,
        'help: /agentarts help — what this plugin can and cannot do',
      ];
      return { kind: 'success', text: lines.join('\n') };
    },
  };

  ctx.effect(
    () => {
      const dispose = commands.register(definition);
      return typeof dispose === 'function' ? dispose : () => {};
    },
    `${name}: command`,
  );
}

/**
 * Capability matrix for `/agentarts help`: what runs automatically, what the
 * agent can call, what the operator can do, and what the plugin deliberately
 * does not do. Rendered from the current switches so it never claims a
 * capability that is turned off.
 *
 * @param config - resolved memory configuration
 * @param readiness - activation readiness
 */
function describeCapabilities(config: ReturnType<typeof resolveConfig>, readiness: { ok: boolean; reason?: string }): string {
  const tools = config.tools.enabled ? 'on' : 'off';
  const capture = config.capture.enabled ? 'on' : 'off';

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
    off: [
      'automatic',
      '  · recall is off: nothing is injected and the model gets no memory hint',
    ],
  }[config.recall.mode];

  return [
    'agentarts-dsh — what this plugin can do',
    '  · session persistence: DSH session events are appended to AgentArts messages under the bare session id (rows skip extraction)',
    ...recallLines,
    '  · every cloud failure of the memory features degrades silently (recall skips, capture logs a warning); a conversation is never blocked',
    `  · capture (${capture}): after a session ends, its dialogue turns are pushed for platform-side extraction`,
    `  · the memory features live in their own cloud session namespace (${config.sessionIdPrefix}<dsh-session-id>),`,
    '    separate from the persisted session log, so both share one Space without mixing message encodings',
    '',
    `agent tools (${tools})`,
    '  · huawei_memory_search(query, top_k?, strategy_type?) — semantic search over the space',
    '  · huawei_memory_save(content) — queue one durable fact as short-term memory for platform extraction',
    '',
    'you can do',
    '  · /agentarts                 status: switches, space, region, actor, endpoint, readiness',
    '  · /agentarts search <query>  query cloud memory directly, without the model',
    '  · /agentarts help            this list',
    '',
    'not provided',
    '  · no citation back to the source events behind a memory',
    '  · no control over platform-side merge/dedup (that is the extraction strategy)',
    '  · no delete tool (the API supports it, it is not exposed)',
    '  · not a live data source: it stores distilled facts, not current data',
    '',
    `current: recall ${config.recall.mode} · tools ${tools} · capture ${capture} · status: ${readiness.ok ? 'ready' : `inactive — ${readiness.reason ?? 'not configured'}`}`,
  ].join('\n');
}
