/**
 * AgentArts session persistence, optional memory extraction and recall for DSH.
 * Static mode uses one configured identity. Provider mode resolves session
 * ownership through the host's memoryIdentity service.
 *
 * @module @huaweicloud/dsh-agentarts-memory
 */

import Schema from '@deepseek-ai/schemastery';

import { registerConnectionCheck, REF_NAME } from './check-connection.js';
import { desktopStartupConnection, desktopStartupStorage, resolveDesktopStorage } from './desktop-startup.js';
import { createLogger } from './memory/log.js';
import {
  type DeploymentConfig,
  DEFAULT_ACTOR_ID,
  ENV_ENDPOINT,
  ENV_RERANK,
  ENV_SPACE_ID,
  ENV_USER_ID,
  resolveConfig,
  type RawMemoryConfig,
} from './memory/memory-config.js';
import { RecallContext } from './memory/context.js';
import { applyRecall } from './memory/recall.js';
import { TOOLS_PROMPT, applyTools, MEMORY_TOOL_NAMES } from './memory/tools.js';
import { SearchCooldown } from './memory/search-throttle.js';
import { MemoryToolOrigin } from './memory/tool-origin.js';
import { DshSessionPersistence } from './persistence/session-persistence.js';
import { SessionJournal, EXTRACT_EVENT_TYPES } from './persistence/journal.js';
import { createDshCodec } from './persistence/message-codec.js';
import { DIALOGUE_EXTRACT_TYPES } from './shared/message-parts.js';
import {
  DESKTOP_STORAGE_FIELD,
  type DesktopStorage,
  type DesktopStorageStatus,
} from './shared/connection-check.js';
import { AgentArtsMemoryClient, resolveMemoryEndpoint } from './shared/agentarts-memory-client.js';
import { CredentialProvider, MEMORY_API_KEY_ENV } from './shared/credential-provider.js';
import {
  MEMORY_IDENTITY_SERVICE,
  SessionIdentities,
  type IdentityMode,
  type MemoryIdentity,
  type MemoryIdentityProvider,
} from './shared/identity.js';
import type { Dispose, SystemPromptRegistry, ToolContext } from './types.js';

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

/** A live setting reference (schemastery `.volatile()` field) or its plain value. */
type Live<T> = T | { get(): T };

/** Read the current value of a possibly-live field. */
function liveOf<T>(value: Live<T> | undefined): T | undefined {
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
  /**
   * The settings page's mirror of the host's extraction overrides. A volatile
   * reference: `apply` commits the launch-environment-derived value into it
   * and re-commits it after every volatile-only save (see
   * {@link commitSettingsMirror}).
   */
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
  if (override.types === undefined && configured !== undefined &&
      (!Array.isArray(configured) || configured.some((type) => !EXTRACT_EVENT_TYPES.includes(type)))) {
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
    throw new Error(`${EXTRACT_TYPES_ENV} must be a comma-separated list of ${EXTRACT_EVENT_TYPES.join(', ')}`);
  }
  return {
    ...(enabled ? { enabled: /^(true|1)$/i.test(enabled) } : {}),
    ...(types ? { types } : {}),
  };
}

/** Expose the host's non-secret extraction overrides for settings display. Runtime validation still owns errors. */
function extractionEnvironmentForSettings() {
  try {
    return extractionEnvironment(process.env);
  } catch {
    return {};
  }
}

/**
 * The cosmokit volatile-reference write channel. The loader's volatile-only
 * commit updates the running fiber's references through this symbol; the
 * plugin uses it to seed the settings page's `extractionEnvironment` with the
 * same launch-environment + process-environment resolution the runtime reads,
 * without importing `@deepseek-ai/cosmokit` (not a declared dependency of the
 * packed artifact). The symbol is a global-registry key, identical across
 * every copy of the library.
 */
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

/**
 * Commit the host-launch-derived extraction overrides into the settings
 * field's volatile reference. The schema default cannot do this: it is
 * evaluated at module import, before the `launchEnvironment` service exists,
 * and the loader's volatile commit would otherwise clobber the ref with that
 * import-time default on every unrelated settings save. The
 * `loader/volatile-update` listener re-commits after each such save, keeping
 * the settings page's view pinned to the same source the runtime reads.
 */
function commitSettingsMirror(field: unknown, value: unknown): void {
  if (isVolatileRef(field)) field[VOLATILE_WRITE](frozenSnapshot(value));
}

/**
 * Settings namespace of this plugin's row: the id `cordis.patch.yml` inserts
 * and the key configuration surfaces address this plugin's config by.
 *
 * Volatile fields remain writable in the DSH settings form. Desktop captures
 * the connection at startup, while other profiles read live settings.
 */
export const MEMORY_SETTINGS_NAMESPACE = 'dsh-agentarts-memory';

export const Config = Schema.object({
  [DESKTOP_STORAGE_FIELD]: Schema.union(['local', 'agentarts'])
    .volatile()
    .description('Session storage for the next Desktop process. Changes require restarting Desktop.'),
  desktopStorageStatus: Schema.any().volatile(),
  endpoint: Schema.string()
    .volatile()
    .description(
      `AgentArts memory data-plane endpoint, e.g. https://memory.cn-southwest-2.huaweicloud-agentarts.com (or ${ENV_ENDPOINT}). Desktop applies changes after restart.`,
    ),
  spaceId: Schema.string()
    .volatile()
    .description(
      `AgentArts memory Space ID from the console (or ${ENV_SPACE_ID}). Session history stays in its original Space. Desktop applies changes after restart.`,
    ),
  authType: Schema.union(['API_KEY', 'IAM'])
    .default('API_KEY')
    .volatile()
    .description(
      'AgentArts memory data-plane authentication (IAM requires an HTTPS endpoint). Desktop applies changes after restart.',
    ),
  apiKey: Schema.string()
    .role('secret')
    .volatile()
    .description(
      'Literal AgentArts memory API key. Prefer a credential reference. Desktop applies changes after restart.',
    ),
  apiKeyEnv: Schema.string()
    .role('credential-ref')
    .default(MEMORY_API_KEY_ENV)
    .volatile()
    .description(
      `Credential reference resolved per request; defaults to ${MEMORY_API_KEY_ENV}. Desktop applies reference changes after restart.`,
    ),
  actorId: Schema.string()
    .volatile()
    .description(
      `Static actor id, overridden by AGENTARTS_MEMORY_USER_ID; default (${DEFAULT_ACTOR_ID}). Desktop applies changes after restart.`,
    ),
  assistantId: Schema.string()
    .volatile()
    .description(
      'Platform assistant id stamped on sessions and messages (default dsh). Desktop applies changes after restart.',
    ),
  identity: Schema.object({
    mode: Schema.union(['static', 'provider'])
      .default('static')
      .volatile()
      .description(
        'static: use AGENTARTS_MEMORY_USER_ID, then actorId, then ' +
          `${DEFAULT_ACTOR_ID}. provider: resolve the actor per DSH session id from the ` +
          `"${MEMORY_IDENTITY_SERVICE}" Cordis service (MemoryIdentityProvider); unresolvable ` +
          'or conflicting identities refuse the operation instead of falling back. Desktop applies changes after restart.',
      ),
  }).description('How the platform identity of a session is selected.'),
  extractionEnvironment: Schema.any()
    .default(extractionEnvironmentForSettings())
    .volatile()
    .description('Host extraction overrides for the settings page. Configure them in the environment.'),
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

/** Read one optional Cordis service without a hard dependency on its package. */
function serviceOf(ctx: ToolContext, name: string): Record<string, unknown> | undefined {
  const service =
    (ctx.get as ((key: string) => unknown) | undefined)?.(name) ??
    (ctx.reflect?.get as ((key: string) => unknown) | undefined)?.(name);
  return service !== null && typeof service === 'object'
    ? (service as Record<string, unknown>)
    : undefined;
}

/**
 * Desktop disables JSONL and starts this plugin concurrently. During teardown
 * the old service is already inactive, but still owns its registration until
 * its dependents finish unloading. A non-strict lookup sees that reservation.
 */
async function waitForPersistenceRelease(ctx: ToolContext): Promise<void> {
  const occupied = () => ctx.get?.('sessionPersistence', false) !== undefined;
  if (!occupied()) return;

  let cleanup: Dispose | void;
  await new Promise<void>((resolve, reject) => {
    const off = ctx.on('internal/service', (service: string) => {
      if (service === 'sessionPersistence' && !occupied()) resolve();
    });
    const timer = setTimeout(() => {
      reject(
        new Error(
          'Timed out waiting for sessionPersistence to be released. Check for another enabled persistence plugin.',
        ),
      );
    }, 10_000);
    cleanup = ctx.effect(() => {
      return () => {
        clearTimeout(timer);
        off();
        reject(new Error('Plugin unloaded while waiting for sessionPersistence'));
      };
    }, `${name}: persistence handoff`);
  }).finally(() => cleanup?.());
}

/** Register the settings check, session persistence and memory features. */
export async function apply(ctx: ToolContext, config: DshConfig = {}): Promise<void> {
  // Environment values read through the launch-environment snapshot when the
  // host provides one: values the Desktop launcher captured reach plugins
  // started from the GUI, where process.env of the shell is not inherited.
  const launchEnv = serviceOf(ctx, 'launchEnvironment') as
    { get?: (name: string) => { value?: string } | undefined } | undefined;
  const envOf = (name: string): string | undefined =>
    launchEnv?.get?.(name)?.value ?? process.env[name];
  // The extraction settings read the same snapshot: a Desktop launch carries
  // DSH_AGENTARTS_MEMORY_EXTRACT_* only in the captured environment, not in
  // the GUI process's process.env.
  const launchEnvironmentSnapshot = new Proxy({} as Record<string, string | undefined>, {
    get: (_target, prop: string | symbol): string | undefined =>
      typeof prop === 'string' ? envOf(prop) : undefined,
  });
  const readMemoryConfig = () =>
    resolveConfig(
      config.memory,
      {
        [ENV_SPACE_ID]: envOf(ENV_SPACE_ID),
        [ENV_ENDPOINT]: envOf(ENV_ENDPOINT),
        [ENV_USER_ID]: envOf(ENV_USER_ID),
        [ENV_RERANK]: envOf(ENV_RERANK),
      },
      config,
    );
  // The settings page must show the extraction overrides the RUNTIME will
  // actually apply — resolved from the same launch-environment snapshot, not
  // from the process environment the schema default could see at import
  // time. Commit that resolution into the settings field's volatile
  // reference; a launch-environment value the page previously missed (the
  // switch showing "off" while rows still wrote skip_extract=false) becomes
  // visible, source-labeled and locked, matching the README contract.
  // `loader/volatile-update` re-commits it after every settings save: the
  // loader's own volatile commit replaces the ref's value with the schema's
  // import-time default whenever the raw config carries no explicit
  // extractionEnvironment, and this listener restores the launch-derived
  // value before the settings describe folds the response for the client.
  const readExtractionForSettings = (): { enabled?: boolean; types?: string[] } => {
    try {
      return extractionEnvironment(launchEnvironmentSnapshot);
    } catch {
      return {};
    }
  };
  commitSettingsMirror(config.extractionEnvironment, readExtractionForSettings());
  const reseedExtractionEnvironment = (paths: readonly (readonly string[])[]): void => {
    if (paths.some((path) => path[0] === 'extractionEnvironment'))
      commitSettingsMirror(config.extractionEnvironment, readExtractionForSettings());
  };
  ctx.on?.('loader/volatile-update', reseedExtractionEnvironment);

  const desktopStorage = desktopStartupStorage(ctx);
  const savedConnection = () => ({
    endpoint: envOf(ENV_ENDPOINT)?.trim() || liveOf(config.endpoint)?.trim() || '',
    spaceId: envOf(ENV_SPACE_ID)?.trim() || liveOf(config.spaceId)?.trim() || '',
    authType: liveOf(config.authType) ?? 'API_KEY',
    apiKey: liveOf(config.apiKey)?.trim() || '',
    apiKeyEnv: liveOf(config.apiKeyEnv)?.trim() || MEMORY_API_KEY_ENV,
    identityMode: liveOf(config.identity?.mode) ?? 'static',
    actorId: envOf(ENV_USER_ID)?.trim() || liveOf(config.actorId)?.trim() || DEFAULT_ACTOR_ID,
    assistantId: liveOf(config.assistantId)?.trim() || 'dsh',
  });
  // Desktop keeps one storage destination for the lifetime of the process.
  // Credentials stored behind the same reference can still rotate normally.
  const startupConnection = desktopStorage === 'agentarts'
    ? desktopStartupConnection(ctx, savedConnection())
    : undefined;
  const runtimeConnection = () => startupConnection ?? savedConnection();
  // Anchors for the shared storage judgment: the boot selector and the
  // settings-page restart banner resolve the credentials document through the
  // same host parser, reached from the running profile's install anchor.
  const desktopProfile = serviceOf(ctx, 'profileContext') as
    { installAnchor?: string; home?: string } | undefined;
  const desktopStorageAnchors: { installAnchor?: string; home?: string } = {
    ...(typeof desktopProfile?.installAnchor === 'string' && desktopProfile.installAnchor
      ? { installAnchor: desktopProfile.installAnchor } : {}),
    ...(typeof desktopProfile?.home === 'string' && desktopProfile.home
      ? { home: desktopProfile.home } : {}),
  };
  const publishDesktopStorage = (): void => {
    if (!desktopStorage) return;
    const saved = savedConnection();
    // The same judgment the boot selector made, so the restart banner reports
    // a change only when the next boot would really pick differently: an old
    // profile whose key sits in the credentials store behind the default
    // reference is already cloud, not "restart to apply".
    const desired = resolveDesktopStorage({
      ...saved,
      apiKeyEnv: liveOf(config.apiKeyEnv),
      [DESKTOP_STORAGE_FIELD]: liveOf(config.desktopSessionStorage),
    }, envOf, desktopStorageAnchors);
    const changed = startupConnection !== undefined &&
      (Object.keys(saved) as Array<keyof typeof saved>).some(key => saved[key] !== startupConnection[key]);
    commitSettingsMirror(config.desktopStorageStatus, {
      current: desktopStorage,
      restartRequired: desired !== desktopStorage || changed,
    } satisfies DesktopStorageStatus);
  };
  publishDesktopStorage();
  if (desktopStorage) ctx.on?.('loader/volatile-update', publishDesktopStorage);
  const apiKeyRefNow = (): string => runtimeConnection().apiKeyEnv;
  const apiKeyRef = apiKeyRefNow();
  if (desktopStorage !== 'local' && !REF_NAME.test(apiKeyRef))
    throw new Error(`apiKeyEnv "${apiKeyRef}" is not a credential reference name`);
  const credentials = serviceOf(ctx, 'credentials') as
    | {
        resolve?: (ref: string) => Promise<{ value?: string } | undefined>;
        describe?: (ref: string) => Promise<{ configured?: boolean }>;
      }
    | undefined;
  const resolveKey = async (reference: string): Promise<string | undefined> => {
    if (!REF_NAME.test(reference))
      throw new Error(`apiKeyEnv "${reference}" is not a credential reference name`);
    // A mounted credential store is authoritative, even on a miss.
    if (credentials?.resolve !== undefined) {
      return (await credentials.resolve(reference))?.value?.trim() || undefined;
    }
    return envOf(reference)?.trim() || undefined;
  };
  const resolveApiKey = async (): Promise<string | undefined> =>
    runtimeConnection().apiKey || resolveKey(apiKeyRefNow());
  const apiKeyConfigured = async (): Promise<boolean> => {
    if (liveOf(config.apiKey)?.trim()) return true;
    if (credentials?.describe !== undefined) {
      try {
        return (await credentials.describe(apiKeyRefNow()))?.configured === true;
      } catch {
        return false;
      }
    }
    return Boolean(envOf(apiKeyRefNow())?.trim());
  };

  const liveSpaceId = (): string => runtimeConnection().spaceId;
  const liveEndpointSource = (): string => runtimeConnection().endpoint;
  const liveAuthType = (): 'API_KEY' | 'IAM' => runtimeConnection().authType;
  const liveEndpoint = (): URL => {
    const url = resolveMemoryEndpoint(liveEndpointSource());
    if (liveAuthType() === 'IAM' && url.protocol !== 'https:') {
      throw new Error('AgentArts memory IAM authentication requires an HTTPS endpoint');
    }
    return url;
  };
  // Flips once THIS scope's persistence service has mounted: the host can
  // keep the previous sessionPersistence registered for up to 10s after the
  // first save, and the client half polls the status route to learn the
  // handoff settled before reloading the Workspaces list.
  const persistenceReady = { value: false };
  registerConnectionCheck(ctx, {
    current: () => ({
      endpoint: liveOf(config.endpoint),
      spaceId: liveOf(config.spaceId),
      authType: savedConnection().authType,
      apiKey: liveOf(config.apiKey),
      apiKeyEnv: savedConnection().apiKeyEnv,
      'identity.mode': liveOf(config.identity?.mode),
    }),
    overrides: () => ({
      endpoint: envOf(ENV_ENDPOINT)?.trim(),
      spaceId: envOf(ENV_SPACE_ID)?.trim(),
    }),
    resolveKey,
    hasProvider: () => typeof serviceOf(ctx, MEMORY_IDENTITY_SERVICE)?.resolve === 'function',
  }, { isReady: () => persistenceReady.value });
  if (desktopStorage === 'local') return;
  const configurationMissing = (): string[] => {
    const missing: string[] = [];
    if (liveSpaceId() === '')
      missing.push(`spaceId — the AgentArts memory Space ID (field "spaceId" or ${ENV_SPACE_ID})`);
    if (liveEndpointSource() === '')
      missing.push(
        `endpoint — the data-plane base URL, e.g. https://memory.cn-southwest-2.huaweicloud-agentarts.com ` +
          `(field "endpoint" or ${ENV_ENDPOINT})`,
      );
    return missing;
  };
  const fullyConfigured = async (): Promise<boolean> =>
    configurationMissing().length === 0 && (liveAuthType() === 'IAM' || (await apiKeyConfigured()));

  // Keep persistence, extraction, and recall on the same identity policy.
  const identities = new SessionIdentities({
    live: () => {
      const { identityMode, actorId, assistantId } = runtimeConnection();
      return {
        mode: identityMode,
        actorId,
        assistantId,
        provider: { resolve: (id: string) => memoryIdentityService(ctx).resolve(id) },
      };
    },
  });
  const credentialProvider = new CredentialProvider({
    authType: liveAuthType,
    resolveApiKey,
  });
  const authenticationSelection = (): readonly string[] => {
    const mode = liveAuthType();
    if (mode === 'IAM') return [mode];
    const literal = runtimeConnection().apiKey;
    return literal ? [mode, 'literal', literal] : [mode, 'reference', apiKeyRefNow()];
  };
  const client = new AgentArtsMemoryClient(
    liveEndpoint,
    liveSpaceId,
    credentialProvider,
    authenticationSelection,
  );
  const { actorId, assistantId } = runtimeConnection();
  const codec = createDshCodec({ actorId, assistantId });

  // The wiring below registers the persistence service and the memory
  // features. It runs immediately when the live configuration is complete,
  // and otherwise waits on a watcher: filling the 设置 page and saving
  // hot-commits the values, the watcher sees them within a second and wires
  // the plugin with no restart at all.
  const wire = async (): Promise<void> => {
    // Fail fast when the live settings ask for provider mode the host cannot
    // serve (hot switches made later surface per operation instead).
    if (runtimeConnection().identityMode === 'provider') memoryIdentityService(ctx);
    const readExtraction = () => extractOptions(config.extract, launchEnvironmentSnapshot);
    readExtraction(); // Validate the environment and settings before registering persistence.
    const journal = new SessionJournal(client, codec, {
      identity: identities,
      extractEnabled: () => readExtraction().extractEnabled,
      extractTypes: () => readExtraction().extractTypes,
    });
    const recallContext = new RecallContext();
    // One search cooldown per plugin instance, shared by the automatic recall
    // lanes and the explicit search tool: a 429 the auto lane saw keeps the
    // model from immediately hammering the same scope, and vice versa. It
    // lives outside the replaceable recall scope so reconfiguration does not
    // silently drop a live backend cooldown.
    const cooldown = new SearchCooldown();
    const recallScope: { dispose?: Dispose | void } = {};
    let toolsActive = false;
    const configureRecall = (): void => {
      recallScope.dispose?.();
      recallScope.dispose = undefined;
      toolsActive = false;
      const memoryConfig = readMemoryConfig();
      if (!memoryConfig.enabled) return;

      // Own recall, tools, and their guidance as a single replaceable scope.
      // The persistence service and its outstanding writes remain active.
      // Every nested registration returns its own disposer, and the effect
      // callback returns one composed teardown: Cordis 4 scopes an effect to
      // the disposer its callback returns, so a `ctx.effect`/`ctx.on` issued
      // while another effect's callback is running would otherwise attach to
      // the plugin fiber and survive this scope's disposal — stacking
      // tools, prompt sections and pre-step listeners on every settings save.
      recallScope.dispose = ctx.effect(() => {
        const teardown: Array<() => void> = [];
        if (memoryConfig.tools.enabled) {
          teardown.push(applyTools(ctx, client, memoryConfig, recallContext, identities, cooldown));
          toolsActive = true;
          journal.toolOrigin ??= new MemoryToolOrigin(MEMORY_TOOL_NAMES, () => toolsActive);
          const systemPrompt = ctx.get?.('systemPrompt') as SystemPromptRegistry | undefined;
          if (memoryConfig.recall.mode !== 'off' && systemPrompt?.section) {
            const section = systemPrompt.section({
              name: 'tool:agentarts_memory',
              order: PROMPT_ORDER,
              text: toolSectionText(memoryConfig),
            });
            if (typeof section === 'function') teardown.push(section as () => void);
          }
        }
        if (memoryConfig.recall.mode === 'auto') {
          teardown.push(
            applyRecall(ctx, client, memoryConfig, recallContext, identities, cooldown),
          );
        }
        return () => {
          for (const dispose of teardown.reverse()) dispose();
        };
      }, `${name}: recall settings`);
    };
    await waitForPersistenceRelease(ctx);
    const persistence = ctx.plugin(DshSessionPersistence, journal);
    try {
      await persistence;
      // The handoff settled and this scope's service owns session storage:
      // the client's readiness poll may release its final list reload now.
      persistenceReady.value = true;
      configureRecall();
      ctx.on?.('loader/volatile-update', (paths: readonly (readonly string[])[]) => {
        if (paths.some(([root]) => root === 'memory')) configureRecall();
      });
    } catch (error) {
      persistenceReady.value = false;
      try {
        await recallScope.dispose?.();
      } finally {
        await persistence.dispose?.();
      }
      throw error;
    }
  };

  if (desktopStorage === 'agentarts') {
    // Boot picked the configured cloud provider. If its credentials are later
    // unavailable, report the cloud error rather than switching to local writes.
    await wire();
    return;
  }
  const missing = [
    ...configurationMissing(),
    ...(liveAuthType() === 'API_KEY' && !(await apiKeyConfigured())
      ? [
          `apiKey — an AgentArts memory API key: the field "apiKey", or a value stored for the ` +
            `credential reference "${apiKeyRef}" (field "apiKeyEnv", environment, or the credentials service)`,
        ]
      : []),
  ];
  if (missing.length === 0) {
    await wire();
    return;
  }
  createLogger(ctx, name).warn(
    'setup pending: required configuration is missing, so nothing is registered yet — ' +
      'sessions wait for the sessionPersistence service and no memory tools exist. ' +
      'Fill these in the plugin 设置 page and save (the watcher wires the plugin within a second, ' +
      'no restart), or set them in the environment/profile patch:\n  - ' +
      missing.join('\n  - '),
  );
  let stopped = false;
  let initializing = false;
  let lastFailure: string | undefined;
  const logger = createLogger(ctx, name);
  const tick = async (): Promise<void> => {
    if (stopped || initializing) return;
    initializing = true;
    try {
      if (!(await fullyConfigured()) || stopped) return;
      await wire();
      stop();
      logger.info('configuration arrived through the settings surface; the plugin is ready');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (stopped || lastFailure === message) return;
      lastFailure = message;
      logger.warn(`wiring after configuration failed: ${message}`);
    } finally {
      initializing = false;
    }
  };
  const watcher = setInterval(() => void tick(), 1000);
  // A settings save must wire the plugin at once, not on the next interval
  // tick: the user saving the connection and immediately starting a new
  // session would otherwise hit a waiting session stack for up to a second.
  const offVolatile = ctx.on?.('loader/volatile-update', () => void tick());
  const stop = () => {
    stopped = true;
    clearInterval(watcher);
    offVolatile?.();
  };
  ctx.effect(() => stop, `${name}: setup watcher`);
}
