import { DEFAULT_ACTOR_ID } from './shared/memory-config.js';
import { resolveMemoryEndpoint } from './shared/agentarts-memory-client.js';
import { CHECK_FIELDS, SETTING_POLICIES, type ConnectionDraft } from './shared/connection-check.js';
import { CredentialProvider, MEMORY_API_KEY_ENV } from './shared/credential-provider.js';
import type { IdentityMode } from './shared/identity.js';

export const REF_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface ConnectionSettings {
  endpoint: string;
  spaceId: string;
  authType: 'API_KEY' | 'IAM';
  apiKey: string;
  apiKeyEnv: string;
  identityMode: IdentityMode;
  actorId: string;
  assistantId: string;
}

export type Overrides = Pick<ConnectionDraft, 'endpoint' | 'spaceId' | 'actorId'>;

export function resolveConnection(draft: ConnectionDraft, env: Overrides): ConnectionSettings {
  let endpoint = env.endpoint || draft.endpoint?.trim() || '';
  try {
    endpoint = resolveMemoryEndpoint(endpoint).origin;
  } catch {
    // Preserve incomplete drafts for setup and field-specific validation.
  }
  return {
    endpoint,
    spaceId: env.spaceId || draft.spaceId?.trim() || '',
    authType: draft.authType === 'IAM' ? 'IAM' : 'API_KEY',
    apiKey: draft.apiKey?.trim() || '',
    apiKeyEnv: draft.apiKeyEnv?.trim() || MEMORY_API_KEY_ENV,
    identityMode: draft['identity.mode'] === 'provider' ? 'provider' : 'static',
    actorId: env.actorId || draft.actorId?.trim() || DEFAULT_ACTOR_ID,
    assistantId: draft.assistantId?.trim() || 'dsh',
  };
}

/** Ignore values shadowed by the selected provider, literal or IAM. */
function effective(value: ConnectionSettings): ConnectionDraft {
  const { identityMode, ...fields } = value;
  return {
    ...fields,
    'identity.mode': identityMode,
    actorId: identityMode === 'static' ? fields.actorId : undefined,
    apiKey: fields.authType === 'IAM' ? undefined : fields.apiKey,
    apiKeyEnv: fields.authType === 'IAM' || fields.apiKey ? undefined : fields.apiKeyEnv,
  };
}

export function changesBetween(from: ConnectionSettings, to: ConnectionSettings) {
  const active = effective(from);
  const proposed = effective(to);
  const policies = CHECK_FIELDS.filter((key) => active[key] !== proposed[key]).map(
    (key) => SETTING_POLICIES[key],
  );
  return {
    restart: policies.some((policy) => policy.apply === 'restart'),
    credentials: policies.some((policy) => policy.apply === 'validated-live'),
    storage: policies.some((policy) => policy.validate === 'storage'),
  };
}

export function credentialProvider(
  settings: ConnectionSettings,
  resolveKey: (reference: string) => Promise<string | undefined>,
): CredentialProvider {
  const { authType, apiKey, apiKeyEnv } = settings;
  return new CredentialProvider({ authType, apiKey, resolveApiKey: () => resolveKey(apiKeyEnv) });
}
