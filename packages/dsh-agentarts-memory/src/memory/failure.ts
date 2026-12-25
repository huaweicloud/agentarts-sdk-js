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
 * @module dsh-agentarts-memory/memory/failure
 */

/** Stable error codes of {@link MemoryError}. */
export type MemoryErrorCode =
  'unconfigured' | 'timeout' | 'aborted' | 'http' | 'network' | 'conflict';

/** Failure of one memory-feature cloud call. `code` is stable and safe to branch on. */
export class MemoryError extends Error {
  /** Stable error code: `unconfigured` | `timeout` | `aborted` | `http` | `network` | `conflict`. */
  code: MemoryErrorCode;

  constructor(code: MemoryErrorCode, message: string) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
  }
}

/**
 * Classify one transport failure into the {@link MemoryError} taxonomy.
 *
 * @param error - whatever the shared data-plane client threw
 * @param label - the operation name for the message
 * @returns the classified error
 */
export function classifyFailure(error: unknown, label: string): MemoryError {
  if (error instanceof MemoryError) return error;
  const name = (error as Error)?.name ?? '';
  if (name === 'TimeoutError') {
    return new MemoryError('timeout', `${label} exceeded its deadline`);
  }
  if (name === 'AbortError') {
    return new MemoryError('aborted', `${label} aborted`);
  }
  const message = error instanceof Error ? error.message : String(error);
  const status = (error as { status?: unknown })?.status;
  const code = (error as { code?: unknown })?.code;
  if (typeof status === 'number' && status === 0) {
    // The SDK reports a severed connection as statusCode 0 with no response.
    return new MemoryError('network', `${label} failed: ${message}`);
  }
  if (typeof status === 'number' && status >= 300) {
    const suffix = typeof code === 'string' && code !== '' ? `[${code}] ${message}` : message;
    return new MemoryError('http', `${label} failed: ${suffix}`);
  }
  return new MemoryError('network', `${label} failed: ${message}`);
}
