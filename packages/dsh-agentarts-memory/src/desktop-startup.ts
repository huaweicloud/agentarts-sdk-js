import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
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

/**
 * Classify the saved Desktop configuration before consulting the credential
 * store: `'agentarts'` when an explicit activation or a directly readable key
 * settles the choice, `'local'` when the profile cannot support the cloud, and
 * `'unresolved'` when only the credential store behind the default reference
 * can decide. The startup probe and the settings page share this step so a
 * profile saved before the reference existed still upgrades correctly.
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
    // Old profiles may use a literal key, the environment, or a saved reference.
    if (mode === 'agentarts' || value(config.apiKey) || reference ||
      value(env(MEMORY_API_KEY_ENV))) return 'agentarts';
  } catch {
    return 'local';
  }
  // Only the credential store behind the (default) reference can decide now.
  return 'unresolved';
}

/**
 * Read whether the harness credentials document holds a value for the default
 * API-key reference, using the host's own synchronous document parser. The
 * mounted `dsh-credentials-local` service answers the same file through
 * `describe()`, so the startup choice and the settings page agree without
 * waiting for an async service: Desktop always mounts the credentials entry
 * (it is a required startup id), and the document exists before boot.
 * @param installAnchor - the profile's package.json, used to resolve the
 * host's `dsh-credentials-local` parser without declaring a dependency.
 * @param home - the harness home holding `.credentials.yaml`.
 * @param env - environment reader for `$DSH_HOME` when no home was supplied.
 * @returns `true` when the document names the reference with a non-empty
 * value, `false` when it does not; a missing or unreadable document is `false`.
 */
function credentialDocumentConfigured(
  installAnchor: string,
  home: string | undefined,
  env: (name: string) => string | undefined,
): boolean {
  try {
    const credentialsLocal = createRequire(installAnchor)('@deepseek-ai/dsh-credentials-local') as {
      parseCredentialsDocument?(text: string, filename: string): CredentialsDocument;
    };
    if (typeof credentialsLocal.parseCredentialsDocument !== 'function') return false;
    const root = home ?? (env('DSH_HOME')?.trim() || join(homedir(), '.dsh'));
    const filename = join(root, '.credentials.yaml');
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
 * @param anchors - the profile's `installAnchor` for resolving the host's
 * credentials parser and its harness `home`; without an anchor the unresolved
 * case conservatively stays local.
 */
export function resolveDesktopStorage(
  config: Record<string, unknown>,
  env: (name: string) => string | undefined,
  anchors: { installAnchor?: string; home?: string } = {},
): DesktopStorage {
  const classified = classifiedDesktopStorage(config, env);
  if (classified !== 'unresolved') return classified;
  if (typeof anchors.installAnchor !== 'string' || !anchors.installAnchor) return 'local';
  return credentialDocumentConfigured(anchors.installAnchor, anchors.home, env)
    ? 'agentarts'
    : 'local';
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
      const row = memoryRow(boot.composeEntries([boot.readProfilePatches('dsh', profile)]));
      if (row?.config && typeof row.config === 'object' && !Array.isArray(row.config)) {
        const launch = ctx.get?.('launchEnvironment') as
          { get?(name: string): { value?: string } | undefined } | undefined;
        const env = (key: string): string | undefined =>
          launch?.get?.(key)?.value ?? process.env[key];
        // The Loader evaluates this selector synchronously, so the credential
        // store is consulted through its document on disk rather than the
        // async service: an old profile whose key lives only behind the
        // default reference still upgrades instead of silently staying local.
        selected = resolveDesktopStorage(row.config as Record<string, unknown>, env, {
          installAnchor: profile.installAnchor,
          home: typeof profile.home === 'string' && profile.home ? profile.home : undefined,
        });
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
