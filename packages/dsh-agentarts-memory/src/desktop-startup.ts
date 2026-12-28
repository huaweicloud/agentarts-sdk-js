import { createRequire } from 'node:module';
import { resolveMemoryEndpoint } from './shared/agentarts-memory-client.js';
import { MEMORY_API_KEY_ENV } from './shared/credential-provider.js';
import { ENV_ENDPOINT, ENV_SPACE_ID } from './memory/memory-config.js';
import { DESKTOP_STORAGE_FIELD, type DesktopStorage } from './shared/connection-check.js';
import type { IdentityMode } from './shared/identity.js';

interface StartupContext {
  get?(name: string): unknown;
  logger?: { warn(message: string): void };
}

interface AppReady {
  onReady(listener: () => void): () => void;
}

interface ConnectionSettings {
  endpoint: string;
  spaceId: string;
  authType: 'API_KEY' | 'IAM';
  apiKey: string;
  apiKeyEnv: string;
  identityMode: IdentityMode;
  actorId: string;
  assistantId: string;
}

interface ProfileRow {
  id: string;
  disabled?: unknown;
  group?: boolean;
  config?: unknown;
}

const selectionsKey = Symbol.for('@huaweicloud/dsh-agentarts-memory/desktop-storage');
type Selection = { storage: DesktopStorage; connection?: ConnectionSettings };
const state = globalThis as typeof globalThis & {
  [selectionsKey]?: WeakMap<AppReady, Selection>;
};
// Share the decision between the bundle's Loader expression and the plugin
// activation, including when the package is reimported by HMR.
const selections = (state[selectionsKey] ??= new WeakMap());

function memoryRow(rows: readonly ProfileRow[]): ProfileRow | undefined {
  for (const row of rows) {
    if (row.disabled === true) continue;
    if (row.id === 'dsh-agentarts-memory') return row;
    if (row.group && Array.isArray(row.config)) {
      const child = memoryRow(row.config as ProfileRow[]);
      if (child) return child;
    }
  }
}

const value = (input: unknown): string => typeof input === 'string' ? input.trim() : '';

/** Honor explicit local mode and preserve complete pre-existing deployments. */
export function configuredDesktopStorage(
  config: Record<string, unknown>,
  env: (name: string) => string | undefined,
): DesktopStorage {
  const mode = config[DESKTOP_STORAGE_FIELD];
  if (mode === 'local') return 'local';
  const space = value(env(ENV_SPACE_ID)) || value(config.spaceId);
  const address = value(env(ENV_ENDPOINT)) || value(config.endpoint);
  if (!space || space === '.' || space === '..' || !address) return 'local';
  const reference = value(config.apiKeyEnv);
  if (reference && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(reference)) return 'local';
  try {
    const endpoint = resolveMemoryEndpoint(address);
    if (config.authType === 'IAM') return endpoint.protocol === 'https:' ? 'agentarts' : 'local';
    if (config.authType !== undefined && config.authType !== 'API_KEY') return 'local';
    // An explicit activation has already been validated by the settings form.
    // Old profiles may use a literal key, the environment, or a saved reference.
    if (mode === 'agentarts' || value(config.apiKey) || reference ||
      value(env(MEMORY_API_KEY_ENV))) return 'agentarts';
  } catch {
    return 'local';
  }
  return 'local';
}

/** Sample Desktop's profile before app readiness. A live install keeps local storage. */
export function desktopStartupStorage(ctx: StartupContext): DesktopStorage | undefined {
  const profile = ctx.get?.('profileContext') as { name?: string; installAnchor?: string } | undefined;
  if (profile?.name !== 'desktop') return undefined;
  const ready = ctx.get?.('appReady') as AppReady | undefined;
  if (typeof ready?.onReady !== 'function') return 'local';
  const previous = selections.get(ready);
  if (previous !== undefined) return previous.storage;
  let started = false;
  ready.onReady(() => { started = true; })();
  let selected: DesktopStorage = 'local';
  if (!started && typeof profile.installAnchor === 'string') {
    try {
      const boot = createRequire(profile.installAnchor)('@deepseek-ai/dsh-app-boot') as {
        readProfilePatches(name: string, profile: object): unknown[];
        composeEntries(layers: unknown[][]): ProfileRow[];
      };
      const row = memoryRow(boot.composeEntries([boot.readProfilePatches('dsh', profile)]));
      if (row?.config && typeof row.config === 'object' && !Array.isArray(row.config)) {
        const launch = ctx.get?.('launchEnvironment') as
          { get?(name: string): { value?: string } | undefined } | undefined;
        selected = configuredDesktopStorage(row.config as Record<string, unknown>,
          key => launch?.get?.(key)?.value ?? process.env[key]);
      }
    } catch {
      ctx.logger?.warn('AgentArts could not read the Desktop startup configuration. Local session storage remains active.');
    }
  }
  selections.set(ready, { storage: selected });
  return selected;
}

/** A plugin remount in the same Desktop process still uses its launch connection. */
export function desktopStartupConnection(ctx: StartupContext, connection: ConnectionSettings): ConnectionSettings {
  const ready = ctx.get?.('appReady') as AppReady | undefined;
  const selected = ready === undefined ? undefined : selections.get(ready);
  return selected === undefined ? connection : (selected.connection ??= connection);
}
