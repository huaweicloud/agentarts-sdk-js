export const CHECK_TIMEOUT_MS = 12_000;
// Leave the host a separate window to clean up a probe on a deadline.
export const CLIENT_TIMEOUT_MS = CHECK_TIMEOUT_MS + 4000;

export const DESKTOP_STORAGE_FIELD = 'desktopSessionStorage';
export type DesktopStorage = 'local' | 'agentarts';
export interface DesktopStorageStatus {
  readonly current: DesktopStorage;
  readonly restartRequired: boolean;
}

/** Only the changed connection fields cross the owner-only DSH route. */
export const CHECK_PATH = '/api/dsh-agentarts-memory/check';
const storage = { apply: 'restart', validate: 'storage' } as const;
const authentication = { apply: 'validated-live', validate: 'active-access' } as const;
const identity = { apply: 'restart', validate: 'identity' } as const;
const live = { apply: 'live', validate: 'local' } as const;

/** Shared by the host and the browser. Each key is a persisted settings path. */
export const SETTING_POLICIES = {
  [DESKTOP_STORAGE_FIELD]: storage,
  endpoint: storage,
  spaceId: storage,
  'identity.mode': identity,
  actorId: identity,
  assistantId: identity,
  authType: authentication,
  apiKey: authentication,
  apiKeyEnv: authentication,
  'extract.enabled': live,
  'extract.types': live,
  'memory.enabled': live,
  'memory.timeoutMs': live,
  'memory.rerank': live,
  'memory.recall.mode': live,
  'memory.recall.timeoutMs': live,
  'memory.recall.topK': live,
  'memory.recall.minScore': live,
  'memory.recall.tokenBudget': live,
  'memory.recall.cacheMs': live,
  'memory.recall.minQueryChars': live,
  'memory.recall.preferenceTokenBudget': live,
  'memory.tools.enabled': live,
} as const;

type Setting = keyof typeof SETTING_POLICIES;
type ConnectionKey = {
  [K in Setting]: (typeof SETTING_POLICIES)[K]['apply'] extends 'live' ? never : K;
}[Setting];

export const CHECK_FIELDS = (Object.keys(SETTING_POLICIES) as Setting[]).filter(
  (key): key is ConnectionKey => SETTING_POLICIES[key].validate !== 'local',
);
export type ConnectionDraft = Partial<Record<ConnectionKey, string>>;

export function needsValidation(paths: readonly string[], target: DesktopStorage): boolean {
  return target === 'agentarts' && CHECK_FIELDS.some((key) => paths.includes(key));
}

// Never forward server messages, credentials, or session data to the form.
export const CHECK_ERRORS = [
  'missingSpace',
  'missingEndpoint',
  'invalidEndpoint',
  'invalidReference',
  'missingKey',
  'newOrigin',
  'environmentConflict',
  'missingProvider',
  'iamFailed',
  'accessDenied',
  'spaceNotFound',
  'checkTimeout',
  'checkFailed',
  'activeDenied',
  'storageFailed',
  'cleanupFailed',
  'busy',
] as const;
export type CheckError = (typeof CHECK_ERRORS)[number];

export const STATUS_PATH = '/api/dsh-agentarts-memory/status';
