export const CHECK_TIMEOUT_MS = 3000;

export const DESKTOP_STORAGE_FIELD = 'desktopSessionStorage';
export type DesktopStorage = 'local' | 'agentarts';
export interface DesktopStorageStatus {
  readonly current: DesktopStorage;
  readonly restartRequired: boolean;
}

/** Only the changed connection fields cross the owner-only DSH route. */
export const CHECK_PATH = '/api/dsh-agentarts-memory/check';
export const CHECK_FIELDS = [
  'spaceId',
  'endpoint',
  'authType',
  'apiKey',
  'apiKeyEnv',
  'identity.mode',
] as const;
export type ConnectionDraft = Partial<Record<(typeof CHECK_FIELDS)[number], string>>;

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
] as const;
export type CheckError = (typeof CHECK_ERRORS)[number];

/**
 * Owner-only readiness probe for the plugin's own persistence handoff. The
 * host can keep the previous sessionPersistence registered for up to 10s
 * after this plugin's first save; list pulls issued in that window return
 * the interim set. The client half polls this route until the plugin's
 * service is mounted, then reloads the Workspaces list once.
 */
export const STATUS_PATH = '/api/dsh-agentarts-memory/status';
