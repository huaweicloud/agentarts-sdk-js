import Schema from '@deepseek-ai/schemastery';
import {
  DEFAULT_ACTOR_ID,
  ENV_ENDPOINT,
  ENV_SPACE_ID,
  type DeploymentConfig,
  type RawMemoryConfig,
} from './shared/memory-config.js';
import {
  DESKTOP_STORAGE_FIELD,
  type DesktopStorage,
  type DesktopStorageStatus,
} from './shared/connection-check.js';
import { MEMORY_API_KEY_ENV } from './shared/credential-provider.js';
import { MEMORY_IDENTITY_SERVICE, type IdentityMode } from './shared/identity.js';
import { DIALOGUE_EXTRACT_TYPES, EXTRACT_EVENT_TYPES } from './shared/message-parts.js';

/** Environment variable overriding `extract.enabled`. */
export const EXTRACT_ENABLED_ENV = 'DSH_AGENTARTS_MEMORY_EXTRACT_ENABLED';
/** Environment variable overriding `extract.types`. */
export const EXTRACT_TYPES_ENV = 'DSH_AGENTARTS_MEMORY_EXTRACT_TYPES';
const EXTRACT_TYPES_HELP = `extract.types must be a subset of ${EXTRACT_EVENT_TYPES.join(', ')}`;

/** A live setting reference (schemastery `.volatile()` field) or its plain value. */
type Live<T> = T | { get(): T };

/** Read the current value of a possibly-live field. */
export function liveOf<T>(value: Live<T> | undefined): T | undefined {
  if (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { get?: unknown }).get === 'function'
  ) {
    return (value as { get(): T }).get();
  }
  return value as T | undefined;
}

/** Configuration accepted from the Cordis patch row. Volatile fields arrive as live references. */
export interface DshConfig extends Omit<
  DeploymentConfig,
  'spaceId' | 'endpoint' | 'actorId' | 'assistantId'
> {
  spaceId?: Live<string>;
  endpoint?: Live<string>;
  actorId?: Live<string>;
  assistantId?: Live<string>;
  authType?: Live<'API_KEY' | 'IAM'>;
  apiKey?: Live<string>;
  /** Credential reference for the API key; defaults to {@link MEMORY_API_KEY_ENV}. */
  apiKeyEnv?: Live<string>;
  identity?: {
    mode?: IdentityMode | Live<IdentityMode>;
  };
  desktopSessionStorage?: Live<DesktopStorage>;
  desktopStorageStatus?: Live<DesktopStorageStatus>;
  restartRequired?: Live<boolean>;
  authenticationGeneration?: Live<number>;
  extractionEnvironment?: Live<{ enabled?: boolean; types?: string[] }>;
  extract?: {
    enabled?: Live<boolean>;
    types?: unknown;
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
): { extractEnabled: boolean; extractTypes: string[] } {
  const override = extractionEnvironment(env);
  const configured = liveOf(config?.types);
  if (
    override.types === undefined &&
    configured !== undefined &&
    (!Array.isArray(configured) || configured.some((type) => !EXTRACT_EVENT_TYPES.includes(type)))
  ) {
    throw new Error(EXTRACT_TYPES_HELP);
  }
  const types = override.types ?? (configured as string[] | undefined) ?? DIALOGUE_EXTRACT_TYPES;
  return {
    extractEnabled: override.enabled ?? liveOf(config?.enabled) ?? true,
    extractTypes: [...new Set(types)],
  };
}

function extractionEnvironment(env: Record<string, string | undefined>): {
  enabled?: boolean;
  types?: string[];
} {
  const enabled = env[EXTRACT_ENABLED_ENV]?.trim();
  if (enabled && !/^(true|false|1|0)$/i.test(enabled)) {
    throw new Error(`${EXTRACT_ENABLED_ENV} must be true, false, 1 or 0`);
  }
  const rawTypes = env[EXTRACT_TYPES_ENV]?.trim();
  const types = rawTypes ? [...new Set(rawTypes.split(',').map((type) => type.trim()))] : undefined;
  if (types?.some((type) => !EXTRACT_EVENT_TYPES.includes(type))) {
    throw new Error(
      `${EXTRACT_TYPES_ENV} must be a comma-separated list of ${EXTRACT_EVENT_TYPES.join(', ')}`,
    );
  }
  return {
    ...(enabled ? { enabled: /^(true|1)$/i.test(enabled) } : {}),
    ...(types ? { types } : {}),
  };
}

/** Expose the host's non-secret extraction overrides for settings display. Runtime validation still owns errors. */
export function extractionEnvironmentForSettings(
  env: Record<string, string | undefined> = process.env,
) {
  try {
    return extractionEnvironment(env);
  } catch {
    return {};
  }
}

// Use the loader’s write symbol without a runtime dependency on cosmokit.
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write');

type WritableVolatileRef = { get(): unknown; [VOLATILE_WRITE]: (value: unknown) => void };

/** Whether a config field is a volatile reference the plugin can commit into. */
function isVolatileRef(value: unknown): value is WritableVolatileRef {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { get?: unknown }).get === 'function' &&
    VOLATILE_WRITE in value
  );
}

/** Deep-freeze plain data so a committed snapshot matches cosmokit's own output shape. */
function frozenSnapshot(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map(frozenSnapshot));
  return Object.freeze(
    Object.fromEntries(Object.entries(value).map(([key, item]) => [key, frozenSnapshot(item)])),
  );
}

export function commitSettingsMirror(field: unknown, value: unknown): void {
  if (isVolatileRef(field)) field[VOLATILE_WRITE](frozenSnapshot(value));
}

/**
 * Settings namespace of this plugin's row: the id `cordis.patch.yml` inserts
 * and the key configuration surfaces address this plugin's config by.
 *
 * Volatile fields remain writable in the DSH settings form. The host fixes
 * the storage and identity at startup.
 */
export const MEMORY_SETTINGS_NAMESPACE = 'dsh-agentarts-memory';

export const Config = Schema.object({
  [DESKTOP_STORAGE_FIELD]: Schema.union(['local', 'agentarts'])
    .volatile()
    .description(
      'Session storage for the next Desktop process. Changes require restarting Desktop.',
    ),
  desktopStorageStatus: Schema.any().volatile(),
  restartRequired: Schema.boolean().volatile(),
  authenticationGeneration: Schema.number().volatile(),
  endpoint: Schema.string()
    .volatile()
    .description(
      `AgentArts memory data-plane endpoint, e.g. https://memory.cn-southwest-2.huaweicloud-agentarts.com (or ${ENV_ENDPOINT}). Restart DSH to apply changes.`,
    ),
  spaceId: Schema.string()
    .volatile()
    .description(
      `AgentArts memory Space ID from the console (or ${ENV_SPACE_ID}). Session history stays in its original Space. Restart DSH to apply changes.`,
    ),
  authType: Schema.union(['API_KEY', 'IAM'])
    .default('API_KEY')
    .volatile()
    .description(
      'AgentArts memory data-plane authentication (IAM requires an HTTPS endpoint). Changes require validation.',
    ),
  apiKey: Schema.string()
    .role('secret')
    .volatile()
    .description(
      'Literal AgentArts memory API key. Prefer a credential reference. Changes require validation.',
    ),
  apiKeyEnv: Schema.string()
    .role('credential-ref')
    .default(MEMORY_API_KEY_ENV)
    .volatile()
    .description(
      `Credential reference resolved per request; defaults to ${MEMORY_API_KEY_ENV}. Reference changes require validation.`,
    ),
  actorId: Schema.string()
    .volatile()
    .description(
      `Static actor id, overridden by AGENTARTS_MEMORY_USER_ID; default (${DEFAULT_ACTOR_ID}). Restart DSH to apply changes.`,
    ),
  assistantId: Schema.string()
    .volatile()
    .description(
      'Platform assistant id stamped on sessions and messages (default dsh). Restart DSH to apply changes.',
    ),
  identity: Schema.object({
    mode: Schema.union(['static', 'provider'])
      .default('static')
      .volatile()
      .description(
        'static: use AGENTARTS_MEMORY_USER_ID, then actorId, then ' +
          `${DEFAULT_ACTOR_ID}. provider: resolve the actor per DSH session id from the ` +
          `"${MEMORY_IDENTITY_SERVICE}" Cordis service (MemoryIdentityProvider); unresolvable ` +
          'or conflicting identities refuse the operation instead of falling back. Restart DSH to apply changes.',
      ),
  }).description('How the platform identity of a session is selected.'),
  extractionEnvironment: Schema.any()
    .default(extractionEnvironmentForSettings())
    .volatile()
    .description(
      'Host extraction overrides for the settings page. Configure them in the environment.',
    ),
  extract: Schema.object({
    enabled: Schema.boolean()
      .default(true)
      .volatile()
      .description(
        'Allow the memory service to extract memories from newly written session-log rows. Live.',
      ),
    types: Schema.array(Schema.union(EXTRACT_EVENT_TYPES))
      .default([...DIALOGUE_EXTRACT_TYPES])
      .volatile()
      .description(
        'Event types allowed to participate; defaults to dialogue; [] skips everything.',
      ),
  }).description('Session-log extraction toggle; the row rules live in EXTRACTION.md.'),
  memory: Schema.object({
    enabled: Schema.boolean()
      .default(true)
      .volatile()
      .description('Master switch of the memory features (session persistence keeps running).'),
    timeoutMs: Schema.number().volatile(),
    rerank: Schema.boolean().volatile(),
    recall: Schema.object({
      mode: Schema.union(['auto', 'tool', 'off']).volatile(),
      timeoutMs: Schema.number().volatile(),
      topK: Schema.number().volatile(),
      minScore: Schema.number().volatile(),
      tokenBudget: Schema.number().volatile(),
      cacheMs: Schema.number().volatile(),
      minQueryChars: Schema.number().volatile(),
      preferenceTokenBudget: Schema.number()
        .volatile()
        .description(
          'Tokens reserved for standing preferences on the first admitted user input (0 disables).',
        ),
    }),
    tools: Schema.object({ enabled: Schema.boolean().volatile() }),
  }).default({}),
});
