/**
 * Session-list refresh on authentication-generation changes.
 *
 * DSH's SessionManager.refreshList() merges concurrent callers into one
 * in-flight pull and answers every merge with the backend that was live when
 * that pull started — including a pull somebody else started while the plugin
 * was idle, which no host snapshot field reveals. A refresh() promise is
 * therefore never evidence that new credentials are listed.
 *
 * One drain loop over `running` and `pending`. A request arriving while a
 * drain runs only sets `pending`; the pull the loop runs next begins strictly
 * after the running pull settled, so it serves every request made while
 * awaiting it (concurrent requests coalesce into it). A generation change
 * from idle additionally runs a barrier pull first, which merges with any
 * in-flight host pull so the fresh pull cannot join one that predates the
 * change. Failures are not retried.
 */

export interface SessionDirectory {
  readonly sessions: {
    /** The client session manager's joined list refresh (`this`-bound). */
    refresh?: () => Promise<void>;
  };
}

export interface SessionRefreshLoop {
  /** Request one coalesced reload (installation, hot load). */
  request(): void;
  /** Reload so a pull beginning after now serves the new credentials. */
  requestForGeneration(): void;
  dispose(): void;
}

export function createSessionRefreshLoop(directory: SessionDirectory): SessionRefreshLoop {
  const sessions = directory.sessions;
  if (typeof sessions?.refresh !== 'function') {
    return { request: () => {}, requestForGeneration: () => {}, dispose: () => {} };
  }
  // DSH's ClientSessions.refresh() delegates through `this`; keep the receiver.
  const refresh = sessions.refresh.bind(sessions);

  let disposed = false;
  let running = false;
  /** Another pull is owed after the running one settles. */
  let pending = false;

  const pull = async (): Promise<void> => {
    try {
      await refresh();
    } catch {
      // The host surfaces list failures; the loop only coordinates.
    }
  };

  const drain = async (barrier: boolean): Promise<void> => {
    if (running) return;
    running = true;
    try {
      if (barrier) {
        // Merge with any in-flight host pull, however it started; the next
        // pull then begins strictly after that one settled.
        await pull();
        if (disposed) return;
        pending = false;
      }
      for (;;) {
        await pull();
        if (disposed || !pending) return;
        pending = false;
      }
    } finally {
      running = false;
    }
  };

  return {
    request(): void {
      if (disposed) return;
      if (running) {
        pending = true;
        return;
      }
      void drain(false);
    },
    requestForGeneration(): void {
      if (disposed) return;
      if (running) {
        pending = true;
        return;
      }
      void drain(true);
    },
    dispose(): void {
      disposed = true;
    },
  };
}
