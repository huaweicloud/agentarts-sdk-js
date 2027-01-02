/**
 * One signal-budgeted await, shared by the recall lanes and the explicit
 * search tool.
 *
 * The HTTP client forwards its signal to fetch, but the awaits in front of
 * and behind the wire (the credential provider, the identity service,
 * session visibility reads) may simply ignore it. Racing the work against
 * the signal bounds every one of those waits: when the signal fires, its
 * own reason — never a translated error — is what surfaces.
 *
 * @module dsh-agentarts-memory/memory/abort
 */

/**
 * Race `work` against `signal`: the earliest settlement wins, and an abort
 * rejects with the signal's own reason so the caller can hand it back
 * unchanged.
 *
 * @param work - the promise to bound
 * @param signal - the abort budget governing the wait
 */
export async function within<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let rejectWait!: (reason: unknown) => void;
  const expired = new Promise<never>((_, reject) => {
    rejectWait = reject;
  });
  const abort = () => rejectWait(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([work, expired]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** A tool can outlive its registration if a setting changes during execution. */
export function toolDeadline(timeoutMs: number, scope: AbortSignal, host?: AbortSignal): AbortSignal {
  const limit = AbortSignal.timeout(timeoutMs);
  return AbortSignal.any(host ? [scope, host, limit] : [scope, limit]);
}
