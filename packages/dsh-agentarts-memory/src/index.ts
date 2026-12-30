/**
 * AgentArts session persistence, optional memory extraction and recall for DSH.
 * Static mode uses one configured identity. Provider mode resolves session
 * ownership through the host's memoryIdentity service.
 *
 * @module @huaweicloud/dsh-agentarts-memory
 */

import {
  EXTRACT_ENABLED_ENV,
  EXTRACT_TYPES_ENV,
  commitSettingsMirror,
  extractOptions,
  extractionEnvironmentForSettings,
  liveOf,
  type DshConfig,
} from './config.js';
export { Config, MEMORY_SETTINGS_NAMESPACE, extractOptions, type DshConfig } from './config.js';

import {
  REF_NAME,
  changesBetween,
  credentialProvider,
  resolveConnection,
} from './connection-settings.js';
import { registerConnectionCheck } from './check-connection.js';
import {
  desktopStartupAnchors,
  desktopStartupConnection,
  desktopStartupStorage,
  resolveDesktopStorage,
} from './desktop-startup.js';
import { createLogger } from './memory/log.js';
import {
  ENV_ENDPOINT,
  ENV_RERANK,
  ENV_SPACE_ID,
  ENV_USER_ID,
  resolveConfig,
} from './memory/memory-config.js';
import { RecallContext } from './memory/context.js';
import { applyRecall } from './memory/recall.js';
import { installRecallProgress } from './memory/recall-progress.js';
import { TOOLS_PROMPT, applyTools, MEMORY_TOOL_NAMES } from './memory/tools.js';
import { SESSION_HISTORY_TOOL_NAME, applySessionHistoryTool } from './memory/session-history.js';
import { SearchCooldown } from './memory/search-throttle.js';
import { MemoryToolOrigin } from './memory/tool-origin.js';
import { DshSessionPersistence } from './persistence/session-persistence.js';
import { SessionJournal } from './persistence/journal.js';
import { createDshCodec } from './persistence/message-codec.js';
import { readHostSource } from './persistence/session-source.js';
import type { ConnectionDraft, DesktopStorageStatus } from './shared/connection-check.js';
import { AgentArtsMemoryClient, resolveMemoryEndpoint } from './shared/agentarts-memory-client.js';
import {
  MEMORY_IDENTITY_SERVICE,
  SessionIdentities,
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
  // Desktop may provide the launcher environment separately from process.env.
  const launchEnv = serviceOf(ctx, 'launchEnvironment') as
    { get?: (name: string) => { value?: string } | undefined } | undefined;
  const envOf = (name: string): string | undefined =>
    launchEnv?.get?.(name)?.value ?? process.env[name];
  const extractionEnv = () => ({
    [EXTRACT_ENABLED_ENV]: envOf(EXTRACT_ENABLED_ENV),
    [EXTRACT_TYPES_ENV]: envOf(EXTRACT_TYPES_ENV),
  });
  const desktopStorage = desktopStartupStorage(ctx);
  const anchors = desktopStartupAnchors(ctx);
  const overrides = () => ({
    endpoint: envOf(ENV_ENDPOINT)?.trim(),
    spaceId: envOf(ENV_SPACE_ID)?.trim(),
    actorId: envOf(ENV_USER_ID)?.trim(),
  });
  const current = (): ConnectionDraft => ({
    endpoint: liveOf(config.endpoint),
    spaceId: liveOf(config.spaceId),
    authType: liveOf(config.authType),
    apiKey: liveOf(config.apiKey),
    apiKeyEnv: liveOf(config.apiKeyEnv),
    'identity.mode': liveOf(config.identity?.mode),
    actorId: liveOf(config.actorId),
    assistantId: liveOf(config.assistantId),
    desktopSessionStorage: liveOf(config.desktopSessionStorage),
  });
  const active = desktopStartupConnection(ctx, resolveConnection(current(), overrides()));
  const apiKeyRef = active.apiKeyEnv;
  // The startup guard checks the reference only when it is the effective key
  // source, mirroring changesBetween's effective-value semantics: IAM never
  // consults it, and a literal key shadows it (the reference goes live the
  // moment the key is removed).
  if (
    desktopStorage !== 'local' &&
    active.authType === 'API_KEY' &&
    !active.apiKey &&
    !REF_NAME.test(apiKeyRef)
  )
    throw new Error(`apiKeyEnv "${apiKeyRef}" is not a credential reference name`);
  const credentialsService = () =>
    serviceOf(ctx, 'credentials') as
      | {
          resolve?: (ref: string) => Promise<{ value?: string } | undefined>;
          describe?: (ref: string) => Promise<{ configured?: boolean }>;
        }
      | undefined;
  const resolveKey = async (reference: string): Promise<string | undefined> => {
    if (!REF_NAME.test(reference))
      throw new Error(`apiKeyEnv "${reference}" is not a credential reference name`);
    // A mounted credential store is authoritative, even on a miss.
    const credentials = credentialsService();
    if (credentials?.resolve !== undefined) {
      return (await credentials.resolve(reference))?.value?.trim() || undefined;
    }
    return envOf(reference)?.trim() || undefined;
  };
  const apiKeyConfigured = async (): Promise<boolean> => {
    if (active.apiKey) return true;
    const credentials = credentialsService();
    if (credentials?.describe !== undefined) {
      try {
        return (await credentials.describe(apiKeyRef))?.configured === true;
      } catch {
        return false;
      }
    }
    return Boolean(await resolveKey(apiKeyRef).catch(() => undefined));
  };

  let running: { client: AgentArtsMemoryClient; journal: SessionJournal } | undefined;
  const consumeApproval = registerConnectionCheck(ctx, {
    current,
    overrides,
    active,
    resolveKey,
    hasProvider: () => typeof serviceOf(ctx, MEMORY_IDENTITY_SERVICE)?.resolve === 'function',
    client: () => running?.client,
    persistence: () => {
      const service = ctx.get?.('sessionPersistence') as DshSessionPersistence | undefined;
      return service?.journal === running?.journal ? service : undefined;
    },
  });
  let restartPending = false;
  const publish = (saved = false): void => {
    const draft = current();
    const next = resolveConnection(draft, overrides());
    const storage = desktopStorage ? resolveDesktopStorage(draft, envOf, anchors) : 'agentarts';
    if (saved) consumeApproval(storage === 'agentarts' ? next : undefined);
    const diff = changesBetween(active, next);
    const restartRequired =
      desktopStorage === 'local'
        ? storage !== 'local'
        : storage === 'local' || diff.restart || diff.credentials;
    if (saved && restartRequired && !restartPending) {
      createLogger(ctx, name).warn(
        'Restart DSH to apply the saved AgentArts connection or storage changes.',
      );
    }
    restartPending = restartRequired;
    if (desktopStorage)
      commitSettingsMirror(config.desktopStorageStatus, {
        current: desktopStorage,
        restartRequired,
      } satisfies DesktopStorageStatus);
    commitSettingsMirror(config.restartRequired, restartRequired);
    commitSettingsMirror(
      config.authenticationGeneration,
      running?.client.authenticationGeneration ?? 0,
    );
    commitSettingsMirror(
      config.extractionEnvironment,
      extractionEnvironmentForSettings(extractionEnv()),
    );
  };
  publish();
  ctx.on?.('loader/volatile-update', () => publish(true));
  if (desktopStorage === 'local') return;

  if (!desktopStorage) {
    const missing = [];
    if (!active.spaceId) missing.push(`spaceId (${ENV_SPACE_ID})`);
    if (!active.endpoint) missing.push(`endpoint (${ENV_ENDPOINT})`);
    if (active.authType === 'API_KEY' && !(await apiKeyConfigured()))
      missing.push(`apiKey or credential reference "${apiKeyRef}"`);
    if (missing.length) {
      createLogger(ctx, name).warn(
        'setup pending: configure ' +
          missing.join(', ') +
          ' and restart DSH to enable session storage.',
      );
      return;
    }
  }

  if (active.identityMode === 'provider') memoryIdentityService(ctx);
  const { actorId, assistantId } = active;
  const identities = new SessionIdentities({
    mode: active.identityMode,
    actorId,
    assistantId,
    provider: { resolve: (id: string) => memoryIdentityService(ctx).resolve(id) },
  });
  const endpoint = resolveMemoryEndpoint(active.endpoint);
  if (active.authType === 'IAM' && endpoint.protocol !== 'https:')
    throw new Error('AgentArts memory IAM authentication requires an HTTPS endpoint');
  const client = new AgentArtsMemoryClient(
    endpoint,
    active.spaceId,
    credentialProvider(active, resolveKey),
  );
  const codec = createDshCodec({ actorId, assistantId });
  const readExtraction = () => extractOptions(config.extract, extractionEnv());
  const readMemoryConfig = () =>
    resolveConfig(config.memory, { [ENV_RERANK]: envOf(ENV_RERANK) }, active);
  readExtraction();
  const journal = new SessionJournal(client, codec, {
    identity: identities,
    hostSource: readHostSource(serviceOf(ctx, 'profileContext')),
    extractEnabled: () => readExtraction().extractEnabled,
    extractTypes: () => readExtraction().extractTypes,
  });
  const recallContext = new RecallContext();
  // Lazy: the progress publisher installs only when memory is (or becomes)
  // enabled, so the master switch registers nothing at all; once installed it
  // keeps the plugin lifetime regardless of later mode switches.
  let recallProgress: ReturnType<typeof installRecallProgress> | undefined;
  // Share the cooldown across policy changes and both search entry points.
  const cooldown = new SearchCooldown();
  const recallScope: { dispose?: Dispose | void } = {};
  let toolsActive = false;
  const configureRecall = (): void => {
    recallScope.dispose?.();
    recallScope.dispose = undefined;
    toolsActive = false;
    const memoryConfig = readMemoryConfig();
    if (!memoryConfig.enabled) return;
    // Outside the inner ctx.effect, installed only for the auto-recall mode
    // (a tool-only profile needs no progress endpoint): once installed the
    // service keeps the plugin lifetime across later settings rounds.
    if (memoryConfig.recall.mode === 'auto') recallProgress ??= installRecallProgress(ctx);

    // Nested Cordis registrations outlive the effect unless we dispose them
    // explicitly. One stack collects every registration of this round; a
    // synchronous throw inside the effect callback discards the returned
    // teardown in Cordis, so the callback itself rolls the stack back and
    // rethrows — no partial round ever leaks registrations or leaves
    // `toolsActive` stuck on.
    recallScope.dispose = ctx.effect(() => {
      const teardown: Array<() => void> = [];
      try {
        if (memoryConfig.tools.enabled) {
          teardown.push(applyTools(ctx, client, memoryConfig, recallContext, identities, cooldown));
          toolsActive = true;
          const historyTool = applySessionHistoryTool(
            ctx, client, memoryConfig, identities, journal,
          );
          if (historyTool) teardown.push(historyTool);
          journal.toolOrigin ??= new MemoryToolOrigin(
            [...MEMORY_TOOL_NAMES, SESSION_HISTORY_TOOL_NAME],
            () => toolsActive,
          );
          const systemPrompt = ctx.get?.('systemPrompt') as SystemPromptRegistry | undefined;
          if (memoryConfig.recall.mode !== 'off' && systemPrompt?.section) {
            const section = systemPrompt.section({
              name: 'tool:agentarts_memory',
              order: PROMPT_ORDER,
              text: toolSectionText(memoryConfig) + (historyTool
                ? ' Use huawei_session_history for prior sessions stored in AgentArts. Search by topic or read a known session ID, then use the returned offsets to inspect more events.'
                : ''),
            });
            if (typeof section === 'function') teardown.push(section as () => void);
          }
        }
        if (memoryConfig.recall.mode === 'auto') {
          teardown.push(
            applyRecall(
              ctx,
              client,
              memoryConfig,
              recallContext,
              identities,
              cooldown,
              recallProgress,
            ),
          );
        }
      } catch (error) {
        toolsActive = false;
        for (const dispose of teardown.reverse()) dispose();
        throw error;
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
    running = { journal, client };
    configureRecall();
    ctx.on?.('loader/volatile-update', (paths: readonly (readonly string[])[]) => {
      if (paths.some(([root]) => root === 'memory')) configureRecall();
    });
  } catch (error) {
    running = undefined;
    try {
      await recallScope.dispose?.();
    } finally {
      await persistence.dispose?.();
    }
    throw error;
  }
}
