/** Connection-check payload and response validation for the settings form. */
import {
  CHECK_ERRORS,
  CHECK_FIELDS,
  CHECK_PATH,
  CLIENT_TIMEOUT_MS,
  type CheckError,
} from '../../shared/connection-check.js';
import { fetchHostRoute } from '../host-route.js';
import type { SettingsPathOp } from './operations.js';

// Use the same relative URL and optional shell transport as DSH's built-in
// upload routes. Only the Host can resolve a redacted key or IAM credentials.
// The client budget leaves the host its own server-side window (plus cleanup
// time) instead of racing it to the wire.
export interface CheckFailure {
  readonly error: CheckError;
  /** Probe id of a failed cleanup; only ever a host-verified `dsh-check-UUID`. */
  readonly probeId?: string;
}

const PROBE_ID = /^dsh-check-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The changed check fields of the ops a validated save is about to write. */
export function checkPayload(ops: readonly SettingsPathOp[]): Record<string, string> {
  const changes: Record<string, string> = {};
  for (const op of ops) {
    const key = op.path.join('.');
    if (!CHECK_FIELDS.includes(key as (typeof CHECK_FIELDS)[number])) continue;
    // An unset apiKey crosses the wire as an explicit clear (empty string).
    changes[key] = op.op === 'unset' ? '' : String(op.value ?? '');
  }
  return changes;
}

export async function checkConnection(changes: Record<string, string>): Promise<CheckFailure | undefined> {
  const signal = AbortSignal.timeout(CLIENT_TIMEOUT_MS);
  try {
    const response = await fetchHostRoute(CHECK_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(changes),
      signal,
    });
    if (!response.ok) throw new Error('Connection check unavailable');
    const result = (await response.json()) as {
      ok?: boolean;
      error?: CheckError;
      sessionId?: unknown;
    };
    if (signal.aborted) return { error: 'checkTimeout' };
    if (result.ok === true) return undefined;
    const error =
      result.error !== undefined && CHECK_ERRORS.includes(result.error) ? result.error : 'checkFailed';
    // Never echo an arbitrary server string: the id is shown only when it
    // already matches the sanitized probe format the host issues.
    const probeId =
      error === 'cleanupFailed' &&
      typeof result.sessionId === 'string' &&
      PROBE_ID.test(result.sessionId)
        ? result.sessionId
        : undefined;
    return { error, probeId };
  } catch (error) {
    if (signal.aborted) return { error: 'checkTimeout' };
    throw error;
  }
}

/** The form field a failed validation points at, if any. */
export function invalidFieldFor(
  failure: CheckFailure | undefined,
  iam: boolean,
): 'spaceId' | 'endpoint' | 'apiKey' | undefined {
  if (failure?.error === 'missingSpace') return 'spaceId';
  if (failure?.error === 'missingEndpoint' || failure?.error === 'invalidEndpoint') return 'endpoint';
  if (failure?.error === 'missingKey' && !iam) return 'apiKey';
  return undefined;
}
