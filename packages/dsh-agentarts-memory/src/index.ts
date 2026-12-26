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
 * Deployment coordinates are shared — one Space, one endpoint, one API key
 * (or IAM) — read from the environment first and the patch row second. The
 * platform identity comes from `identity.mode`: `static` (default) uses one
 * configured actor/assistant pair for every session; `provider` resolves the
 * actor per DSH session id from the `memoryIdentity` Cordis service and
 * refuses operations it cannot attribute. Either way the identity is stamped
 * on every Session creation and message row of both layers.
 *
 * @module @huaweicloud/dsh-agentarts-memory
 */

import Schema from '@deepseek-ai/schemastery';

import { createLogger } from './memory/log.js';
import {
  type DeploymentConfig,
  DEFAULT_ACTOR_ID,
  resolveConfig,
  type RawMemoryConfig,
} from './memory/memory-config.js';
import { RecallContext } from './memory/context.js';
import { applyRecall } from './memory/recall.js';
import { TOOLS_PROMPT, applyTools } from './memory/tools.js';
import { DshSessionPersistence } from './persistence/session-persistence.js';
import { SessionJournal, EXTRACT_EVENT_TYPES } from './persistence/journal.js';
import { createDshCodec } from './persistence/message-codec.js';
import { AgentArtsMemoryClient, resolveMemoryEndpoint } from './shared/agentarts-memory-client.js';
import { CredentialProvider, MEMORY_API_KEY_ENV } from './shared/credential-provider.js';
import {
  MEMORY_IDENTITY_SERVICE,
  SessionIdentities,
  type IdentityMode,
  type MemoryIdentity,
  type MemoryIdentityProvider,
} from './shared/identity.js';
import type { SystemPromptRegistry, ToolContext } from './types.js';

export type { MemoryIdentity, MemoryIdentityProvider };
export {
  MEMORY_IDENTITY_SERVICE,
  normalizeIdentity,
  SessionIdentityError,
} from './shared/identity.js';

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
export interface DshConfig extends DeploymentConfig {
  authType?: 'API_KEY' | 'IAM';
  apiKey?: string;
  identity?: {
    mode?: IdentityMode;
  };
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
  identity: Schema.object({
    mode: Schema.union(['static', 'provider'])
      .default('static')
      .description(
        'static: one configured actor for every session (top-level actorId, then ' +
          `${DEFAULT_ACTOR_ID}). provider: resolve the actor per DSH session id from the ` +
          `"${MEMORY_IDENTITY_SERVICE}" Cordis service (MemoryIdentityProvider); unresolvable ` +
          'or conflicting identities refuse the operation instead of falling back.',
      ),
  }).description('How the platform identity of a session is selected.'),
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
      mode: Schema.union(['auto', 'tool', 'off']),
      enabled: Schema.boolean(),
      timeoutMs: Schema.number(),
      topK: Schema.number(),
      minScore: Schema.number(),
      tokenBudget: Schema.number(),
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
 * Look up the host's {@link MemoryIdentityProvider} from the Cordis generic
 * service `memoryIdentity`. Anything that is not an object with a `resolve`
 * function counts as absent.
 *
 * @param ctx - Cordis plugin context
 */
function memoryIdentityService(ctx: ToolContext): MemoryIdentityProvider {
  const service = ctx.get?.(MEMORY_IDENTITY_SERVICE) ?? ctx.reflect?.get?.(MEMORY_IDENTITY_SERVICE);
  if (service === null || typeof service !== 'object' || typeof service.resolve !== 'function') {
    throw new Error(
      `identity.mode "provider" requires the "${MEMORY_IDENTITY_SERVICE}" Cordis service — ` +
        'a MemoryIdentityProvider whose resolve(sessionId) returns the platform identity ' +
        '(actorId, optional assistantId) bound to the DSH session id',
    );
  }
  return service as MemoryIdentityProvider;
}

/**
 * Register the merged plugin.
 *
 * @param ctx - Cordis plugin context
 * @param config - the row's `config` from the bundle patch
 */
export async function apply(ctx: ToolContext, config: DshConfig = {}): Promise<void> {
  const memoryConfig = resolveConfig(config.memory, process.env, config);
  const { spaceId, actorId, assistantId } = memoryConfig;
  if (!spaceId) throw new Error('Set AGENTARTS_MEMORY_SPACE_ID for the AgentArts memory space');
  const endpoint = resolveMemoryEndpoint(memoryConfig.endpoint);
  if (config.authType === 'IAM' && endpoint.protocol !== 'https:') {
    throw new Error('AgentArts memory IAM authentication requires an HTTPS endpoint');
  }
  const mode = config.identity?.mode ?? 'static';
  if (mode !== 'static' && mode !== 'provider') throw new Error('Invalid identity.mode');
  // Validate at startup, then follow service replacement or removal.
  if (mode === 'provider') memoryIdentityService(ctx);
  const identities = new SessionIdentities({
    mode,
    actorId,
    assistantId,
    provider:
      mode === 'provider' ? { resolve: (id) => memoryIdentityService(ctx).resolve(id) } : undefined,
  });
  const credentialProvider = new CredentialProvider({
    authType: config.authType,
    apiKey: config.apiKey,
    allowLocalFallback: endpoint.protocol === 'http:',
  });
  const client = new AgentArtsMemoryClient(endpoint, spaceId, credentialProvider);
  const codec = createDshCodec(mode === 'static' ? { actorId, assistantId } : undefined);
  const journal = new SessionJournal(client, codec, {
    identity: identities,
    ...extractOptions(config.extract),
  });
  await ctx.plugin(DshSessionPersistence, journal);

  // The master switch: when off, nothing of the memory features is registered.
  if (!memoryConfig.enabled) {
    createLogger(ctx, name).info(
      'memory features disabled (memory.enabled: false); session persistence keeps running',
    );
    return;
  }

  const recallContext = new RecallContext();
  if (memoryConfig.tools.enabled) {
    applyTools(ctx, client, memoryConfig, recallContext, identities);
    if (memoryConfig.recall.mode === 'off') return;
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
    applyRecall(ctx, client, memoryConfig, recallContext, identities);
  }
}
