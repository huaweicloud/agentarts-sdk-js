/**
 * Sidebar feedback for AgentArts session-storage faults.
 *
 * One compact persistent warning beside the New Session button (the
 * `sidebar.session.action` HOC slot) while the host-observed health of the
 * session directory (list) or session creation (create) is faulty. The host
 * owns classification: the status route serves only fixed sanitized codes,
 * never raw upstream messages, session data or credential details. The client
 * never probes AgentArts itself; it reads the owner-only status route (a
 * same-origin host-only read) while its layer is mounted and the document
 * visible: once on mount, again when the session-list store publishes a
 * settled baseline, right after a Retry, and on a short cadence so a fresh
 * New Session failure is reflected promptly.
 *
 * Layout: the HOC children (the host's New Session button) are forwarded
 * inside a plugin-owned flex stack that takes the host row's stretch while
 * faulty, so the button keeps its full width in the expanded row; in the
 * collapsed rail the stack keeps the icon-column geometry (36px) and the
 * warning collapses to one focusable mark whose Tooltip (the rc.1 primitives
 * Tooltip, openOnClick) carries the message: a keyboard user reaches it by
 * Tab, and Enter either runs the single Retry (a list fault) or reads the
 * create fault's reason without re-sending a create.
 */
import {
  createElement,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import css from './StorageFault.module.css';
import {
  readPersistenceStatus,
  type PersistenceFaultCode,
  type PersistenceFaults,
  type PersistenceStatus,
} from './host-route.js';

/** rc.1 primitives the layer needs; resolved at runtime like the settings rows. */
type Primitives = { Tooltip: unknown };
/**
 * The Tooltip's one-anchor child contract (see ui-primitives Tooltip.tsx):
 * `children` is passed through createElement's third argument, so it is
 * optional on the props type itself.
 */
type TooltipProps = {
  label: string;
  openOnClick?: boolean;
  portal?: boolean;
  side?: 'right';
  children?: ReactNode;
};

function requirePrimitives(): Primitives | undefined {
  try {
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives/client') as Primitives;
    return typeof primitives?.Tooltip === 'function' ? primitives : undefined;
  } catch {
    return undefined;
  }
}

/** Fixed sanitized fault codes the status route may serve. */
export type StorageFaultCode = PersistenceFaultCode;
type StorageFaultKind = 'list' | 'create';
/** Only the codes and kinds the host may report; host-route drops the rest. */
type Faults = PersistenceFaults;
type Translate = (key: string) => string;

const STATUS_TIMEOUT_MS = 1500;
/**
 * Short visible cadence: a failed user-initiated New Session is not
 * observable through the session-list store, so the only prompt reflection
 * is a same-origin status read. Paused while the document is hidden.
 */
const FAULT_POLL_MS = 4_000;

/** Copy keys the injected `t` translates (the settings namespace's). */
const LIST_COPY: Record<StorageFaultCode, string> = {
  auth: 'storageListAuth',
  unavailable: 'storageListUnavailable',
  'rate-limit': 'storageListRateLimit',
};
const CREATE_COPY: Record<StorageFaultCode, string> = {
  auth: 'storageCreateAuth',
  unavailable: 'storageCreateUnavailable',
  'rate-limit': 'storageCreateRateLimit',
};

/** The HOC layer: forwards `children` and appends one warning while faulty. */
function StorageFaultLayer(props: {
  /** True when the sidebar renders the wide row; the rail gets the narrow mark. */
  wide?: boolean;
  children: ReactNode;
  faults: Faults;
  busy: boolean;
  retry: () => void;
  t: Translate;
}): ReactNode {
  const kind: StorageFaultKind | undefined =
    props.faults.list !== undefined
      ? 'list'
      : props.faults.create !== undefined
        ? 'create'
        : undefined;
  if (kind === undefined) return props.children;
  const code = props.faults[kind]!;
  const copy = props.t(kind === 'list' ? LIST_COPY[code] : CREATE_COPY[code]);
  const narrow = props.wide !== true;
  const warning = narrow
    ? narrowWarning(kind, copy, props)
    : createElement(
        'p',
        { role: 'status', 'data-agentarts-storage-fault': kind, className: css.warning },
        createElement('span', { 'aria-hidden': true, className: css.mark }),
        createElement(
          'span',
          { className: css.copy },
          createElement('span', { className: css.text }, copy),
          kind === 'list'
            ? createElement(
                'button',
                {
                  type: 'button',
                  disabled: props.busy,
                  'aria-busy': props.busy || undefined,
                  onClick: props.retry,
                  className: css.retry,
                },
                props.t('storageRetry'),
              )
            : null,
        ),
      );
  // While faulty the wrapper owns the layout: it takes the host row's
  // stretch (the row's New Session button would otherwise compete with the
  // warning in the host's own flex) and stacks the forwarded children —
  // full width — above the compact warning. In the collapsed rail the
  // wrapper keeps the icon-column geometry (no stretch, 36px).
  return createElement(
    'div',
    {
      'data-agentarts-storage-fault': '',
      'data-narrow': narrow ? '' : undefined,
      className: css.root,
    },
    createElement('div', { className: css.content }, props.children),
    warning,
  );
}

/**
 * The collapsed-rail warning: one focusable mark inside the rc.1 primitives
 * Tooltip (openOnClick, portal — the rail's ancestors may clip content), so
 * Tab/hover/tap all disclose the fault copy. The anchor is one button whose
 * behavior follows the kind: a list fault runs the single-flight retry on
 * Enter/click (its accessible name says so); a create fault is a plain
 * disclosure control — activating it only toggles the Tooltip, never
 * re-sends a create. When the Tooltip is unavailable (a host older than the
 * rc.1 primitives), the anchor alone still carries the message through its
 * accessible name and a native title.
 */
function narrowWarning(
  kind: StorageFaultKind,
  copy: string,
  props: { busy: boolean; retry: () => void; t: Translate },
): ReactNode {
  const Tooltip = requirePrimitives()?.Tooltip as
    | ((tooltipProps: TooltipProps) => ReactNode)
    | undefined;
  const isList = kind === 'list';
  const name = isList ? `${copy} ${props.t('storageRetry')}` : copy;
  const anchor = createElement(
    'button',
    {
      type: 'button',
      disabled: isList ? props.busy : undefined,
      'aria-busy': isList ? props.busy || undefined : undefined,
      'aria-label': name,
      // The native title is the no-Tooltip fallback only: with the Tooltip
      // present, two overlapping bubbles would describe one anchor.
      title: Tooltip ? undefined : name,
      onClick: isList ? props.retry : undefined,
      className: css.narrowButton,
    },
    createElement('span', { 'aria-hidden': true, className: css.mark }),
  );
  return createElement(
    'p',
    { role: 'status', 'data-agentarts-storage-fault': kind, 'data-narrow': '', className: css.warning },
    Tooltip
      ? createElement(Tooltip, { label: copy, openOnClick: true, portal: true, side: 'right' }, anchor)
      : anchor,
  );
}

export interface StorageFaultContext {
  /** The plugin's locale namespace, declared so the framework injects `t`. */
  readonly locale: string;
  /**
   * The client session manager: its single-flight list refresh, and the
   * session-list store whose settled baseline tells the watch the host has
   * observed a list outcome (no AgentArts call of its own).
   */
  readonly sessions: {
    refresh?: () => Promise<void>;
    list?: {
      subscribe(listener: () => void): () => void;
      getSnapshot(): { phase?: unknown };
    };
  };
  /** Register a `sidebar.session.action` HOC layer through the DSH slot service. */
  readonly slots: {
    inject(name: string, register: () => unknown): unknown;
    register<Props>(
      options: {
        name: string;
        id: string;
        order?: number;
        locale?: string;
      },
      view: (props: Props) => unknown,
    ): unknown;
  };
  effect(install: () => () => void): unknown;
}

/**
 * One bounded status watch scoped to the render lifetime. One status read is
 * in flight at a time. A refresh joins a pending (not-yet-started) refresh
 * waiter; when any read starts, that pending waiter becomes the read's active
 * waiter. A refresh arriving while a read is in flight always waits for the
 * next read. A read publishes only when no newer refresh is pending; finishing
 * it resolves its active waiter, then immediately starts the next read if one
 * is pending, and schedules the 4s cadence only when idle. Timers pause while
 * the document is hidden and resume with one read on visibility return.
 * Disposal aborts the watch's signal, clears its timer and resolves active and
 * pending waiters.
 */
function watchStatus(state: { faults: Faults; listeners: Set<() => void> }): {
  refresh(): Promise<void>;
  dispose(): void;
} {
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false;
  let active: { readonly promise: Promise<void>; readonly resolve: () => void } | undefined;
  let pending: { readonly promise: Promise<void>; readonly resolve: () => void } | undefined;
  const publish = (faults: Faults): void => {
    if (faults.list === state.faults.list && faults.create === state.faults.create) return;
    state.faults = faults;
    for (const listener of [...state.listeners]) listener();
  };
  const clearTimer = (): void => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };
  const documentOf = (): Document | undefined =>
    typeof document === 'undefined' || typeof document.addEventListener !== 'function'
      ? undefined
      : document;
  const owner = documentOf();
  const visible = (): boolean => owner?.visibilityState !== 'hidden';
  const scheduleTimer = (): void => {
    if (signal.aborted || reading || pending !== undefined || !visible()) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      pump(true);
    }, FAULT_POLL_MS);
    timer.unref?.();
  };
  const startRead = (): void => {
    reading = true;
    active = pending;
    pending = undefined;
    void (async () => {
      let settled: PersistenceStatus | undefined;
      try {
        settled = await readPersistenceStatus(
          AbortSignal.any([signal, AbortSignal.timeout(STATUS_TIMEOUT_MS)]),
        );
      } catch {
        // A failed read publishes nothing; the cadence or a Retry tries again.
      }
      if (
        settled !== undefined &&
        settled.state === 'ready' &&
        pending === undefined &&
        !signal.aborted
      ) {
        publish(settled.faults);
      }
    })().finally(() => {
      reading = false;
      const waiter = active;
      active = undefined;
      waiter?.resolve();
      if (signal.aborted) return;
      if (pending !== undefined) pump(true);
      else scheduleTimer();
    });
  };
  const pump = (allowPoll: boolean): void => {
    if (signal.aborted || reading || !visible()) return;
    if (pending !== undefined) {
      clearTimer();
      startRead();
      return;
    }
    if (!allowPoll) return;
    clearTimer();
    startRead();
  };
  const onVisible = (): void => {
    if (signal.aborted) return;
    clearTimer();
    pump(true);
  };
  owner?.addEventListener('visibilitychange', onVisible);
  pump(true);
  return {
    refresh(): Promise<void> {
      if (signal.aborted) return Promise.resolve();
      if (pending !== undefined) return pending.promise;
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      pending = { promise, resolve };
      clearTimer();
      pump(false);
      return promise;
    },
    dispose(): void {
      if (signal.aborted) return;
      clearTimer();
      owner?.removeEventListener('visibilitychange', onVisible);
      lifetime.abort();
      const waiters = [active, pending];
      active = undefined;
      pending = undefined;
      for (const waiter of waiters) waiter?.resolve();
    },
  };
}

/**
 * Install the sidebar warning: the shared status watch plus one
 * `sidebar.session.action` layer. The layer subscribes to the fault state
 * through one external store (single-flight reads; publishes only on real
 * changes) and renders `children` unchanged while the storage is healthy.
 */
export function registerStorageFault(ctx: StorageFaultContext): void {
  if (typeof ctx.slots?.inject !== 'function' || typeof ctx.slots?.register !== 'function') return;
  const state = { faults: {} as Faults, listeners: new Set<() => void>() };
  const subscribe = (listener: () => void): (() => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  };
  const getSnapshot = (): Faults => state.faults;
  const watch = watchStatus(state);
  // A settled session-list baseline means the host has observed a real list
  // outcome (a refresh, including the one Retry awaits): read the status
  // once, then stop listening — no further AgentArts involvement. A list
  // refresh failure is not projected into the store, which is why the short
  // cadence below remains the prompt reflection for New Session failures.
  const sessionsList = ctx.sessions?.list;
  let unsubscribeList: (() => void) | undefined;
  if (typeof sessionsList?.subscribe === 'function') {
    const onListSettled = (): void => {
      const snapshot =
        typeof sessionsList.getSnapshot === 'function' ? sessionsList.getSnapshot() : undefined;
      if (snapshot?.phase !== 'ready') return;
      unsubscribeList?.();
      unsubscribeList = undefined;
      void watch.refresh();
    };
    unsubscribeList = sessionsList.subscribe(onListSettled);
    onListSettled();
  }
  let retrying: Promise<void> | undefined;
  const retry = (): Promise<void> => {
    if (retrying !== undefined) return retrying;
    // The host observes the list outcome during the refresh; only then is
    // a forced status read meaningful. A rejected refresh leaves the
    // warning up and Retry usable — the fault may still be fresh. The lock
    // and the button's busy state live until that post-refresh read has
    // published, and overlapping Retry calls share this one run.
    retrying = (async () => {
      try {
        await ctx.sessions.refresh?.call(ctx.sessions);
      } catch {
        // Observed by the host through its own error surfaces; not a fault
        // classification of our own.
      }
      await watch.refresh();
    })().finally(() => {
      retrying = undefined;
    });
    return retrying;
  };
  ctx.slots.inject('sidebar.session.action', () =>
    ctx.slots.register(
      // Declaring the locale namespace makes the render machinery
      // synthesize the `t` seat on the component props, the same injection
      // the settings rows use — no hand-rolled locale hook.
      {
        name: 'sidebar.session.action',
        id: 'agentarts-storage-fault',
        order: 100,
        locale: ctx.locale,
      },
      (props: { wide?: boolean; children?: ReactNode; t?: Translate }) => {
        // Hooks are unconditional across healthy/fault transitions: the layer
        // body returns `children` directly only after both hooks ran.
        const faults = useSyncExternalStore(subscribe, getSnapshot);
        const [busy, setBusy] = useState(false);
        const mounted = useRef(true);
        useEffect(() => {
          mounted.current = true;
          return () => {
            mounted.current = false;
          };
        }, []);
        const onRetry = (): void => {
          setBusy(true);
          void retry().finally(() => {
            if (mounted.current) setBusy(false);
          });
        };
        const t = props.t ?? ((key: string) => key);
        return StorageFaultLayer({
          wide: props.wide,
          children: props.children ?? null,
          faults,
          busy,
          retry: onRetry,
          t,
        });
      },
    ),
  );
  ctx.effect(() => () => {
    unsubscribeList?.();
    watch.dispose();
  });
}
