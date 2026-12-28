export const CHECK_TIMEOUT_MS = 3000;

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
