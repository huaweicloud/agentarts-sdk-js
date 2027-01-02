/**
 * Same-origin calls to the plugin's own Host routes.
 *
 * Every client route read shares one URL and transport rule: resolve the
 * route path relative to DSH's document base (a deployment under a path prefix
 * keeps it), use the shell's optional `__DSH_TRANSPORT__.fetch` and otherwise
 * the page `fetch`, and refuse redirects. Callers own their abort/timeout
 * signal and the streaming or JSON handling of the response, so transport
 * errors keep their original shape.
 */
import { STATUS_PATH } from '../shared/connection-check.js';

/** Fixed sanitized fault codes the status route may serve. */
export type PersistenceFaultCode = 'auth' | 'unavailable' | 'rate-limit';

/** Sanitized storage fault view of one session-storage scope. */
export interface PersistenceFaults {
  list?: PersistenceFaultCode;
  create?: PersistenceFaultCode;
}

/** One settled read of the plugin's status route. */
export type PersistenceStatus =
  | { readonly state: 'absent' }
  | { readonly state: 'pending' }
  | { readonly state: 'ready'; readonly faults: PersistenceFaults };

const FAULT_CODES: readonly PersistenceFaultCode[] = ['auth', 'unavailable', 'rate-limit'];

function faultCode(value: unknown): PersistenceFaultCode | undefined {
  return typeof value === 'string' && (FAULT_CODES as readonly string[]).includes(value)
    ? (value as PersistenceFaultCode)
    : undefined;
}

/** Fetch one Host route with DSH's same-origin transport rules. */
export function fetchHostRoute(
  path: string,
  init: RequestInit,
  params?: URLSearchParams,
): Promise<Response> {
  const page = globalThis as typeof globalThis & {
    document: { baseURI: string };
    __DSH_TRANSPORT__?: { fetch?: typeof fetch };
  };
  // Keep the route relative to the document base rather than root-anchored:
  // on Web the app may live under a path prefix, as the built-in routes do.
  const url = new URL(path.startsWith('/') ? path.slice(1) : path, page.document.baseURI);
  if (params !== undefined) {
    for (const [key, value] of params) url.searchParams.append(key, value);
  }
  const send =
    page.__DSH_TRANSPORT__?.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  return send(url.href, {
    ...init,
    redirect: 'error',
    mode: 'same-origin',
  });
}

/**
 * Read the plugin's owner-only status route once. A 404 means the plugin's
 * server half is not loaded; any non-ready or malformed answer is pending.
 * Transport failures reject so each caller can keep its own semantics.
 */
export async function readPersistenceStatus(signal: AbortSignal): Promise<PersistenceStatus> {
  const response = await fetchHostRoute(STATUS_PATH, { method: 'GET', signal });
  if (response.status === 404) return { state: 'absent' };
  if (!response.ok) return { state: 'pending' };
  const result = (await response.json().catch(() => null)) as {
    ready?: unknown;
    list?: unknown;
    create?: unknown;
  } | null;
  if (result?.ready !== true) return { state: 'pending' };
  const faults: PersistenceFaults = {};
  const list = faultCode(result.list);
  if (list !== undefined) faults.list = list;
  const create = faultCode(result.create);
  if (create !== undefined) faults.create = create;
  return { state: 'ready', faults };
}
