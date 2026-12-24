/** Failure kinds the session store maps HTTP errors onto. */
export type SessionStoreErrorKind =
  | 'request_failed'
  | 'already_exists'
  | 'not_found'
  | 'conflict'
  | 'duplicate_message'
  | 'missing_fork_prefix'
  | 'unavailable'
  | 'queue_full';

/** Details of a session store failure. */
export interface SessionStoreErrorDetails {
  code?: string;
  status?: number;
  retryAfter?: string | null;
}

/** One failure of the AgentArts-backed session store. */
export class SessionStoreError extends Error {
  /** Stable failure kind, safe to branch on. */
  kind: SessionStoreErrorKind;
  /** AgentArts error code when the backend supplied one. */
  code?: string;
  /** HTTP status code when the failure came from HTTP. */
  status?: number;
  /** `Retry-After` header value, when the backend supplied one. */
  retryAfter?: string | null;
  /** Absolute epoch ms until which a retriable failure should not be re-sent. */
  retryAt?: number;

  constructor(
    kind: SessionStoreErrorKind,
    message: string,
    { code, status, retryAfter }: SessionStoreErrorDetails = {},
  ) {
    super(message);
    this.kind = kind;
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
