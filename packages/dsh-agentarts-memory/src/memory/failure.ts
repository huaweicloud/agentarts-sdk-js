/**
 * The memory features' failure boundary: translate transport errors into one
 * stable taxonomy so the callers in front of the model degrade instead of
 * leaking transport types into the agent loop.
 *
 * The translation reads the shapes the shared data-plane client throws
 * (`SessionStoreError` with `status`/`code`, SDK `MemoryAPIException` with
 * `statusCode 0` for severed connections, DOMException names for aborts) —
 * without importing them: the memory layer depends only on this taxonomy.
 *
 * Messages are fixed short texts, never the backend's original wording: an
 * error message that reaches the model or the user must not quote response
 * bodies, queries, credentials or endpoints. The operation label and the
 * classification carry everything the caller can act on; `status`, `retryAt`
 * and the format-limited backend `code` stay on the error for internal
 * policy and diagnostics only.
 *
 * @module dsh-agentarts-memory/memory/failure
 */

/** Stable error codes of {@link MemoryError}. */
export type MemoryErrorCode =
  | 'unconfigured'
  | 'timeout'
  | 'aborted'
  | 'rate_limited'
  | 'server'
  | 'request'
  | 'unauthorized'
  | 'not_found'
  | 'network'
  | 'conflict';

/**
 * Failure of one memory-feature cloud call. `code` is stable and safe to
 * branch on; `status`/`backendCode`/`retryAt` are diagnostics for policy,
 * never text to surface.
 */
export class MemoryError extends Error {
  /** Stable error code, safe to branch on. */
  code: MemoryErrorCode;
  /** HTTP status when the failure came from HTTP; kept for policy, not for display. */
  status?: number;
  /** Format-limited backend error code (e.g. `AgentArts.01020001`) for diagnostics. */
  backendCode?: string;
  /** Absolute epoch ms until which a retry should wait, when the backend said so. */
  retryAt?: number;

  constructor(
    code: MemoryErrorCode,
    message: string,
    details: { status?: number; backendCode?: string; retryAt?: number } = {},
  ) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
    this.status = details.status;
    this.backendCode = details.backendCode;
    this.retryAt = details.retryAt;
  }
}

/** Fixed, model-facing wording per code: short, action-free, leak-free. */
const MESSAGE_BY_CODE: Record<MemoryErrorCode, string> = {
  unconfigured: 'is not configured',
  timeout: 'timed out',
  aborted: 'was cancelled',
  rate_limited: 'was rate-limited by the memory service; retry later',
  server: 'failed because the memory service is unavailable',
  request: 'failed because the request was rejected by the memory service',
  unauthorized: 'failed because the memory credentials were rejected',
  not_found: 'failed because the memory resource was not found',
  network: 'failed to reach the memory service',
  conflict: 'was refused by the memory identity policy',
};

function messageFor(code: MemoryErrorCode, label: string): string {
  return `${label} ${MESSAGE_BY_CODE[code]}`;
}

/** Map one HTTP status onto the failure taxonomy. */
function httpCode(status: number): MemoryErrorCode {
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status >= 500) return 'server';
  // 400, 422 and any other 4xx the backend rejects the request with.
  return 'request';
}

/** Read a numeric HTTP status off whatever shape an error carries it in. */
function statusOf(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const status =
    (error as { status?: unknown; statusCode?: unknown }).status ??
    (error as { statusCode?: unknown }).statusCode;
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined;
}

/** Read a string error code off whatever shape an error carries it in. */
function codeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const holder = error as { code?: unknown; errorCode?: unknown };
  const raw = holder.code ?? holder.errorCode;
  return typeof raw === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(raw) ? raw : undefined;
}

/** Read an already-absolute epoch-ms retry deadline the error carries. */
function retryAtOf(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const retryAt = (error as { retryAt?: unknown }).retryAt;
  return typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : undefined;
}

/** Read the raw `Retry-After` header text an error may carry. */
function headerOf(error: unknown): string | undefined {
  const raw = (error as { retryAfter?: unknown }).retryAfter;
  return typeof raw === 'string' ? raw : undefined;
}

/**
 * Parse a `Retry-After` value (delay-seconds or HTTP-date) into an absolute
 * epoch-ms deadline. Returns `undefined` when absent, malformed or already in
 * the past — the caller then applies its own default.
 */
export function parseRetryAfter(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && trimmed !== '') {
    const until = now + seconds * 1000;
    return until > now ? until : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && parsed > now ? parsed : undefined;
}

/**
 * Classify one transport failure into the {@link MemoryError} taxonomy.
 *
 * @param error - whatever the shared data-plane client threw
 * @param label - the operation name for the message
 * @returns the classified error with a fixed, leak-free message
 */
export function classifyFailure(error: unknown, label: string): MemoryError {
  if (error instanceof MemoryError) return error;
  // A thrown non-Error (null, undefined, a string, a number) must not crash
  // the translation itself — it lands in the safe generic wording.
  if (error === null || error === undefined || typeof error !== 'object') {
    return new MemoryError('network', messageFor('network', label));
  }
  const name =
    typeof (error as { name?: unknown }).name === 'string' ? (error as { name: string }).name : '';
  if (name === 'TimeoutError') {
    return new MemoryError('timeout', messageFor('timeout', label));
  }
  if (name === 'AbortError') {
    return new MemoryError('aborted', messageFor('aborted', label));
  }
  if (name === 'MemoryNamespaceSwitchError') {
    // The shared client refuses to dispatch a pinned request whose backend
    // the live settings switched away from before the send. That is an
    // operator action, not a transport fault: a non-transient class, never
    // recorded as a network failure.
    return new MemoryError('conflict', messageFor('conflict', label));
  }
  const status = statusOf(error);
  const backendCode = codeOf(error);
  // A transport already parsed Retry-After into an absolute epoch-ms deadline
  // (SessionStoreError.retryAt): that value is authoritative. Only when no
  // such field exists is the raw header text parsed here.
  const retryAt = retryAtOf(error) ?? parseRetryAfter(headerOf(error));
  if (status === 0) {
    // The SDK reports a severed connection as statusCode 0 with no response.
    return new MemoryError('network', messageFor('network', label));
  }
  if (status !== undefined && status >= 300) {
    const code = httpCode(status);
    return new MemoryError(code, messageFor(code, label), { status, backendCode, retryAt });
  }
  // Unknown exception shapes get the safe generic wording, never their text.
  return new MemoryError('network', messageFor('network', label), {
    backendCode,
    retryAt,
  });
}
