import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolveMemoryEndpoint } from './shared/agentarts-memory-client.js';
import { MEMORY_API_KEY_ENV } from './shared/credential-provider.js';
import { ENV_ENDPOINT, ENV_SPACE_ID } from './memory/memory-config.js';
import { DESKTOP_STORAGE_FIELD, type DesktopStorage } from './shared/connection-check.js';
import { REF_NAME, type ConnectionSettings } from './connection-settings.js';

interface StartupContext {
  get?(name: string): unknown;
  logger?: { warn(message: string): void };
}

/** Subset of the host's credentials-local module this file reads at startup. */
interface CredentialsDocument {
  refs: Map<string, string>;
}

/** Resolved location of the credentials document, per the host's `resolveSpec`. */
interface CredentialsAnchors {
  /** The profile's package.json, resolving host packages without a dependency. */
  installAnchor?: string;
  /** The harness home the profile reports. */
  home?: string;
  /** Composed `credentials` entry config (may carry `path` / `dshHome`). */
  credentialsConfig?: Record<string, unknown>;
  /** Evaluates host expressions before credential services have mounted. */
  ctx?: StartupContext;
}

interface AppReady {
  onReady(listener: () => void): () => void;
}

interface ProfileRow {
  id: string;
  disabled?: unknown;
  group?: boolean;
  config?: unknown;
}

const selectionsKey = Symbol.for('@huaweicloud/dsh-agentarts-memory/desktop-storage');
type Selection = {
  storage: DesktopStorage;
  /** Anchors the startup probe resolved, for the settings-page mirror. */
  anchors?: CredentialsAnchors;
};
const state = globalThis as typeof globalThis & {
  [selectionsKey]?: WeakMap<AppReady, Selection>;
};
// Share the decision between the bundle's Loader expression and the plugin
// activation, including when the package is reimported by HMR.
const selections = (state[selectionsKey] ??= new WeakMap());

// The last enabled entry wins, including entries nested under enabled groups.
function profileConfig(
  rows: readonly ProfileRow[],
  id: string,
): Record<string, unknown> | undefined {
  for (let i = rows.length - 1; i >= 0; --i) {
    const row = rows[i]!;
    if (row.disabled === true) continue;
    if (row.group && Array.isArray(row.config)) {
      const child = profileConfig(row.config, id);
      if (child) return child;
    } else if (
      row.id === id &&
      row.config &&
      typeof row.config === 'object' &&
      !Array.isArray(row.config)
    ) {
      return row.config as Record<string, unknown>;
    }
  }
}

// Loader expressions remain raw until their entry mounts. Evaluate through the host.
function credentialsConfigValue(
  raw: unknown,
  ctx: StartupContext | undefined,
  installAnchor: string,
): unknown {
  if (!raw || typeof raw !== 'object' || !('__jsExpr' in raw) || typeof raw.__jsExpr !== 'string')
    return raw;
  if (ctx === undefined) return undefined;
  try {
    const loader = createRequire(installAnchor)('@deepseek-ai/cordis-plugin-loader') as {
      interpolate?(scope: object, value: unknown): unknown;
    };
    if (typeof loader.interpolate !== 'function') return undefined;
    return loader.interpolate(ctx, raw);
  } catch {
    return undefined;
  }
}

const value = (input: unknown): string => (typeof input === 'string' ? input.trim() : '');

// A schema-filled default reference alone cannot activate a keyless profile.
export function classifiedDesktopStorage(
  config: Record<string, unknown>,
  env: (name: string) => string | undefined,
): 'agentarts' | 'local' | 'unresolved' {
  const mode = config[DESKTOP_STORAGE_FIELD];
  if (mode === 'local') return 'local';
  const space = value(env(ENV_SPACE_ID)) || value(config.spaceId);
  const address = value(env(ENV_ENDPOINT)) || value(config.endpoint);
  if (!space || space === '.' || space === '..' || !address) return 'local';
  const reference = value(config.apiKeyEnv);
  try {
    const endpoint = resolveMemoryEndpoint(address);
    if (config.authType === 'IAM') return endpoint.protocol === 'https:' ? 'agentarts' : 'local';
    if (config.authType !== undefined && config.authType !== 'API_KEY') return 'local';
    // A literal key authenticates by itself; a stale reference name beside it
    // never reaches a credential store, so it cannot downgrade a working
    // profile. The reference only decides when it is the effective source.
    if (value(config.apiKey)) return 'agentarts';
    if (reference && !REF_NAME.test(reference)) return 'local';
    // An explicit activation has already been validated by the settings form.
    // Old profiles may use the environment, or a saved reference that differs
    // from the schema default.
    if (
      mode === 'agentarts' ||
      (reference && reference !== MEMORY_API_KEY_ENV) ||
      value(env(MEMORY_API_KEY_ENV))
    )
      return 'agentarts';
  } catch {
    return 'local';
  }
  // Only the credential store behind the (default) reference can decide now.
  return 'unresolved';
}

// Consult the same credentials document as the host while the async service is starting.
function credentialDocumentConfigured(anchors: CredentialsAnchors): boolean {
  const { installAnchor, home, credentialsConfig, ctx } = anchors;
  if (typeof installAnchor !== 'string' || !installAnchor) return false;
  try {
    const credentialsLocal = createRequire(installAnchor)('@deepseek-ai/dsh-credentials-local') as {
      parseCredentialsDocument?(text: string, filename: string): CredentialsDocument;
      resolveSpec?(config: { path?: unknown; dshHome?: unknown }): { filename?: unknown };
    };
    if (
      typeof credentialsLocal.parseCredentialsDocument !== 'function' ||
      typeof credentialsLocal.resolveSpec !== 'function'
    )
      return false;
    const rawPath = credentialsConfigValue(credentialsConfig?.path, ctx, installAnchor);
    const rawHome = credentialsConfigValue(credentialsConfig?.dshHome, ctx, installAnchor);
    const path = typeof rawPath === 'string' ? rawPath : undefined;
    const dshHome = typeof rawHome === 'string' ? rawHome : undefined;
    const effective = {
      ...(path !== undefined ? { path } : {}),
      ...(dshHome !== undefined ? { dshHome } : {}),
    };
    if (path === undefined && dshHome === undefined) effective.dshHome = home;
    const filename = credentialsLocal.resolveSpec(effective)?.filename;
    if (typeof filename !== 'string' || !filename) return false;
    const document = credentialsLocal.parseCredentialsDocument(
      readFileSync(filename, 'utf8'),
      filename,
    );
    return (document.refs.get(MEMORY_API_KEY_ENV)?.trim().length ?? 0) > 0;
  } catch {
    return false;
  }
}

// The Loader evaluates disabled synchronously. The restart banner uses the same decision.
export function resolveDesktopStorage(
  config: Record<string, unknown>,
  env: (name: string) => string | undefined,
  anchors: CredentialsAnchors = {},
): DesktopStorage {
  const classified = classifiedDesktopStorage(config, env);
  if (classified !== 'unresolved') return classified;
  return credentialDocumentConfigured(anchors) ? 'agentarts' : 'local';
}

/** Sample Desktop's profile before app readiness. A live install keeps local storage. */
export function desktopStartupStorage(ctx: StartupContext): DesktopStorage | undefined {
  const profile = ctx.get?.('profileContext') as
    { name?: string; installAnchor?: string; home?: string } | undefined;
  if (profile?.name !== 'desktop') return undefined;
  const ready = ctx.get?.('appReady') as AppReady | undefined;
  if (typeof ready?.onReady !== 'function') return 'local';
  const previous = selections.get(ready);
  if (previous !== undefined) return previous.storage;
  let started = false;
  ready.onReady(() => {
    started = true;
  })();
  let selected: DesktopStorage = 'local';
  if (!started && typeof profile.installAnchor === 'string') {
    try {
      const boot = createRequire(profile.installAnchor)('@deepseek-ai/dsh-app-boot') as {
        readProfilePatches(name: string, profile: object): unknown[];
        composeEntries(layers: unknown[][]): ProfileRow[];
      };
      const rows = boot.composeEntries([boot.readProfilePatches('dsh', profile)]);
      const config = profileConfig(rows, 'dsh-agentarts-memory');
      const anchors: CredentialsAnchors = {
        installAnchor: profile.installAnchor,
        home: typeof profile.home === 'string' && profile.home ? profile.home : undefined,
        credentialsConfig: profileConfig(rows, 'credentials'),
        ctx,
      };
      if (config) {
        const launch = ctx.get?.('launchEnvironment') as
          { get?(name: string): { value?: string } | undefined } | undefined;
        const env = (key: string): string | undefined =>
          launch?.get?.(key)?.value ?? process.env[key];
        selected = resolveDesktopStorage(config, env, anchors);
      }
      selections.set(ready, { storage: selected, anchors });
      return selected;
    } catch {
      ctx.logger?.warn(
        'AgentArts could not read the Desktop startup configuration. Local session storage remains active.',
      );
    }
  }
  selections.set(ready, { storage: selected });
  return selected;
}

// Keep the same binding across plugin remounts within a host process.
const connectionKey = Symbol.for('@huaweicloud/dsh-agentarts-memory/connection');
const host = globalThis as typeof globalThis & {
  [connectionKey]?: WeakMap<object, ConnectionSettings>;
};
const connections = (host[connectionKey] ??= new WeakMap());

export function desktopStartupConnection(
  ctx: StartupContext,
  connection: ConnectionSettings,
): ConnectionSettings {
  const owner = ctx.get?.('appReady') ?? ctx.get?.('profileContext');
  if (!owner || typeof owner !== 'object') return connection;
  const previous = connections.get(owner);
  if (previous) return previous;
  connections.set(owner, connection);
  return connection;
}

// The settings mirror needs the same profile and credentials path as the startup selector.
export function desktopStartupAnchors(ctx: StartupContext): CredentialsAnchors {
  const ready = ctx.get?.('appReady') as AppReady | undefined;
  const cached = ready === undefined ? undefined : selections.get(ready);
  const base = cached?.anchors;
  const profile = ctx.get?.('profileContext') as
    { installAnchor?: string; home?: string } | undefined;
  return {
    ...(base ?? {
      ...(typeof profile?.installAnchor === 'string' && profile.installAnchor
        ? { installAnchor: profile.installAnchor }
        : {}),
      ...(typeof profile?.home === 'string' && profile.home ? { home: profile.home } : {}),
    }),
    ctx,
  };
}
