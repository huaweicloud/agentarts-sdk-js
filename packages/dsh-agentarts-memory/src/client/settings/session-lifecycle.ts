/** Session-list refresh lifecycle for authentication and installation changes. */
import type { DesktopStorageStatus } from '../../shared/connection-check.js';
import { readPersistenceStatus } from '../host-route.js';
import { createSessionRefreshLoop } from '../session-directory.js';
import type { ConfigForm, ConfigSnapshot } from './contract.js';
import { storedAt } from './operations.js';

export interface ClientSessions {
  refresh?: () => Promise<void>;
  /** Session-list store: a `phase: 'ready'` snapshot is a settled baseline. */
  list?: {
    subscribe(listener: () => void): () => void;
    getSnapshot(): { phase?: unknown };
  };
}

export interface ClientRemote {
  $on?: (event: string, listener: (...args: any[]) => void) => () => void;
}

export interface DesktopStorageStatusSource {
  get(): DesktopStorageStatus | undefined;
}

// The host waits up to ten seconds for a previous persistence service to release.
const HANDOFF_WAIT_MS = 10_000;
const READINESS_POLL_MS = 250;
const READINESS_PROBE_TIMEOUT_MS = 1500;

type Readiness = 'ready' | 'pending' | 'absent';

/** The settings document's authentication generation, if the host publishes one. */
function generationOf(snapshot: ConfigSnapshot): number | undefined {
  const generation = storedAt(snapshot.value, 'authenticationGeneration');
  return typeof generation === 'number' ? generation : undefined;
}

// Probe the plugin's own owner-only status route with the same transport the
// settings check uses. `absent` (404) means the plugin's server half is not
// loaded: there is nothing to wait for, so the watcher stops.
async function probePersistenceStatus(): Promise<Readiness> {
  try {
    return (await readPersistenceStatus(AbortSignal.timeout(READINESS_PROBE_TIMEOUT_MS))).state;
  } catch {
    return 'pending';
  }
}

export interface SessionRefreshLifecycleOptions {
  readonly form: Pick<ConfigForm, 'getSnapshot' | 'subscribe'>;
  readonly sessions: ClientSessions;
  readonly remote?: ClientRemote;
  readonly desktopStorageStatus?: DesktopStorageStatusSource;
}

export function installSessionRefreshLifecycle(
  options: SessionRefreshLifecycleOptions,
): () => void {
  const { form, sessions, remote, desktopStorageStatus } = options;
  const desktop = desktopStorageStatus?.get() !== undefined || 'dshDesktop' in globalThis;
  // The loop reloads the session list once the form's authentication
  // generation moves — always after any in-flight pull settles, so the
  // reload cannot merge into one that predates the new credentials.
  const loop = createSessionRefreshLoop({ sessions });
  let generation = generationOf(form.getSnapshot()) ?? 0;
  const unsubscribe = form.subscribe(() => {
    const next = generationOf(form.getSnapshot());
    if (next === undefined || next === generation) return;
    generation = next;
    loop.requestForGeneration();
  });

  // Installation can hand off persistence on Web. A settings save never
  // remounts persistence. Only installation needs a bounded readiness watch.
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  const install = () => {
    clearTimeout(timer);
    const version = ++attempt;
    const deadline = Date.now() + HANDOFF_WAIT_MS;
    const check = async (): Promise<void> => {
      const last = Date.now() >= deadline;
      const state = await probePersistenceStatus();
      if (disposed || version !== attempt) return;
      if (state === 'ready') loop.request();
      else if (state === 'pending' && !last) {
        timer = setTimeout(check, Math.max(0, Math.min(READINESS_POLL_MS, deadline - Date.now())));
      }
    };
    loop.request();
    void check();
  };
  if (!desktop) install();
  const off = desktop ? undefined : remote?.$on?.('plugin-manager/changed', install);
  return () => {
    disposed = true;
    clearTimeout(timer);
    unsubscribe();
    loop.dispose();
    off?.();
  };
}
