import { readFileSync } from 'node:fs';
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

/** Subset of the host's credentials-local module this file reads at startup. */
interface CredentialsDocument {
  refs: Map<string, string>;
  records: Map<string, unknown>;
  ignoredKeys: string[];
}

/** Resolved location of the credentials document, per the host's `resolveSpec`. */
interface CredentialsAnchors {
  /** The profile's package.json, resolving host packages without a dependency. */
  installAnchor?: string;
  /** The harness home the profile reports. */
  home?: string;
  /** Composed `credentials` entry config (may carry `path` / `dshHome`). */
  credentialsConfig?: Record<string, unknown>;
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
type Selection = {
  storage: DesktopStorage;
  connection?: ConnectionSettings;
  /** Anchors the startup probe resolved, for the settings-page mirror. */
  anchors?: CredentialsAnchors;
};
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

/** The composed `credentials` entry's config, when the host mounts one. */
function credentialsRowConfig(rows: readonly ProfileRow[]): Record<string, unknown> | undefined {
  for (const row of rows) {
    if (row.disabled === true) continue;
    if (row.id === 'credentials') {
      if (row.config && typeof row.config === 'object' && !Array.isArray(row.config)) {
        return row.config as Record<string, unknown>;
      }
      return {};
    }
  }
}

const value = (input: unknown): string => typeof input === 'string' ? input.trim() : '';

/**
 * Classify the saved Desktop configuration before consulting the credential
 * store: `'agentarts'` when an explicit activation or a directly readable key
 * settles the choice, `'local'` when the profile cannot support the cloud, and
 * `'unresolved'` when only the credential store behind the default reference
 * can decide. The startup probe and the settings page share this step so a
 * profile saved before the reference existed still upgrades correctly.
 *
 * A reference that merely equals the schema-applied default does NOT settle
 * the choice by itself: raw profile patches never carried it (the settings
 * form's schema fills it in), so treating it as explicit would flip every
 * keyless profile to cloud and leave an un-dismissable restart banner. Only a
 * reference that differs from the default was written deliberately; the
 * default itself defers to the same credential-store probe the boot selector
 * runs.
 */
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
  if (reference && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(reference)) return 'local';
  try {
    const endpoint = resolveMemoryEndpoint(address);
    if (config.authType === 'IAM') return endpoint.protocol === 'https:' ? 'agentarts' : 'local';
    if (config.authType !== undefined && config.authType !== 'API_KEY') return 'local';
    // An explicit activation has already been validated by the settings form.
    // Old profiles may use a literal key, the environment, or a saved reference
    // that differs from the schema default.
    if (mode === 'agentarts' || value(config.apiKey) ||
      (reference && reference !== MEMORY_API_KEY_ENV) ||
      value(env(MEMORY_API_KEY_ENV))) return 'agentarts';
  } catch {
    return 'local';
  }
  // Only the credential store behind the (default) reference can decide now.
  return 'unresolved';
}

/**
 * Read whether the harness credentials document holds a value for the default
 * API-key reference, using the host's own synchronous document parser and the
 * host's own location resolution. The mounted `dsh-credentials-local` service
 * answers the same file through `describe()`, so the startup choice and the
 * settings page agree without waiting for an async service: Desktop always
 * mounts the credentials entry (it is a required startup id), and the document
 * exists before boot.
 *
 * The document's location comes from the composed `credentials` entry's config
 * through the host's exported `resolveSpec`: an explicit `config.path` wins,
 * then `config.dshHome`, then the harness home, then `$DSH_HOME`/`~/.dsh`.
 * Reading the fixed default path here instead would desynchronize from the
 * real provider — a host pointed at a custom file would disagree with the
 * boot selector on whether the key exists.
 * @param anchors - the profile anchors and the composed credentials config.
 * @param env - environment reader for `$DSH_HOME` when no home was supplied.
 * @returns `true` when the document names the reference with a non-empty
 * value, `false` when it does not; a missing or unreadable document is `false`.
 */
function credentialDocumentConfigured(
  anchors: CredentialsAnchors,
  env: (name: string) => string | undefined,
): boolean {
  const { installAnchor, home, credentialsConfig } = anchors;
  if (typeof installAnchor !== 'string' || !installAnchor) return false;
  try {
    const credentialsLocal = createRequire(installAnchor)('@deepseek-ai/dsh-credentials-local') as {
      parseCredentialsDocument?(text: string, filename: string): CredentialsDocument;
      resolveSpec?(config: { path?: unknown; dshHome?: unknown }): { filename?: unknown };
    };
    if (typeof credentialsLocal.parseCredentialsDocument !== 'function' ||
      typeof credentialsLocal.resolveSpec !== 'function') return false;
    const path = typeof credentialsConfig?.path === 'string' ? credentialsConfig.path : undefined;
    const dshHome = typeof credentialsConfig?.dshHome === 'string' ? credentialsConfig.dshHome : undefined;
    // Mirror the host's precedence: resolveSpec resolves `path`/`dshHome`
    // against the process cwd, so supply the harness home the host's own
    // launcher would default to. A host that set neither falls back to the
    // profile's home, then $DSH_HOME, then ~ exactly like resolveDshHome.
    const effective = { ...(path !== undefined ? { path } : {}), ...(dshHome !== undefined ? { dshHome } : {}) };
    if (path === undefined && dshHome === undefined) effective.dshHome = home;
    const filename = credentialsLocal.resolveSpec(effective)?.filename;
    if (typeof filename !== 'string' || !filename) return false;
    const document = credentialsLocal.parseCredentialsDocument(readFileSync(filename, 'utf8'), filename);
    return (document.refs.get(MEMORY_API_KEY_ENV)?.trim().length ?? 0) > 0;
  } catch {
    return false;
  }
}

/**
 * Resolve the effective Desktop storage for a saved configuration. The Loader
 * expression and the settings page both call this, so the choice a boot made
 * and the one the restart banner reports cannot drift apart: a profile whose
 * key lives only behind the default reference in the credentials store
 * upgrades to AgentArts, while the same profile without any stored key stays
 * local. Everything stays synchronous — the Loader evaluates `disabled`
 * expressions synchronously and a Promise would read as truthy.
 * @param config - the composed plugin row from the profile patches.
 * @param env - environment reader (launch environment over the process).
 * @param anchors - the profile's `installAnchor`, harness `home`, and the
 * composed credentials entry's config; without an anchor the unresolved case
 * conservatively stays local.
 */
export function resolveDesktopStorage(
  config: Record<string, unknown>,
  env: (name: string) => string | undefined,
  anchors: CredentialsAnchors = {},
): DesktopStorage {
  const classified = classifiedDesktopStorage(config, env);
  if (classified !== 'unresolved') return classified;
  return credentialDocumentConfigured(anchors, env) ? 'agentarts' : 'local';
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
  ready.onReady(() => { started = true; })();
  let selected: DesktopStorage = 'local';
  if (!started && typeof profile.installAnchor === 'string') {
    try {
      const boot = createRequire(profile.installAnchor)('@deepseek-ai/dsh-app-boot') as {
        readProfilePatches(name: string, profile: object): unknown[];
        composeEntries(layers: unknown[][]): ProfileRow[];
      };
      const rows = boot.composeEntries([boot.readProfilePatches('dsh', profile)]);
      const row = memoryRow(rows);
      const anchors: CredentialsAnchors = {
        installAnchor: profile.installAnchor,
        home: typeof profile.home === 'string' && profile.home ? profile.home : undefined,
        credentialsConfig: credentialsRowConfig(rows),
      };
      if (row?.config && typeof row.config === 'object' && !Array.isArray(row.config)) {
        const launch = ctx.get?.('launchEnvironment') as
          { get?(name: string): { value?: string } | undefined } | undefined;
        const env = (key: string): string | undefined =>
          launch?.get?.(key)?.value ?? process.env[key];
        // The Loader evaluates this selector synchronously, so the credential
        // store is consulted through its document on disk rather than the
        // async service: an old profile whose key lives only behind the
        // default reference still upgrades instead of silently staying local.
        // The composed `credentials` row supplies the document's real location
        // (config.path / config.dshHome), so the probe reads the same file the
        // mounted provider will.
        selected = resolveDesktopStorage(row.config as Record<string, unknown>, env, anchors);
      }
      selections.set(ready, { storage: selected, anchors });
      return selected;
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

/**
 * The anchors the startup probe resolved for this process, for the settings
 * page's storage mirror: reusing them (install anchor, harness home, and the
 * composed credentials entry's config) keeps `restartRequired` evaluating the
 * same document the boot selector read, including a host-custom credentials
 * path. Falls back to the profile context alone when the probe never ran.
 */
export function desktopStartupAnchors(ctx: StartupContext): CredentialsAnchors {
  const ready = ctx.get?.('appReady') as AppReady | undefined;
  const cached = ready === undefined ? undefined : selections.get(ready);
  if (cached?.anchors !== undefined) return cached.anchors;
  const profile = ctx.get?.('profileContext') as
    { installAnchor?: string; home?: string } | undefined;
  return {
    ...(typeof profile?.installAnchor === 'string' && profile.installAnchor
      ? { installAnchor: profile.installAnchor } : {}),
    ...(typeof profile?.home === 'string' && profile.home
      ? { home: profile.home } : {}),
  };
}
