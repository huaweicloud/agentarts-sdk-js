/** Shared settings panel for the bundle and its component row. */
import type { DesktopStorageStatus } from '../shared/connection-check.js';
import { en, zh, type CopyKey } from './locales.js';
import { registerMemoryViews, type MemoryViewContext } from './memory-views.js';
import { registerStorageFault } from './storage-fault.js';
import type { ConfigForm, SettingsMirror } from './settings/contract.js';
import { MemoryRowConfig } from './settings/form.js';
import { recallChoice } from './settings/operations.js';
import {
  installSessionRefreshLifecycle,
  type ClientRemote,
  type ClientSessions,
} from './settings/session-lifecycle.js';

export { FIELDS, type FieldSpec } from './settings/schema.js';
export { buildOps, type SettingsPathOp } from './settings/operations.js';
export { summaryLine } from './settings/form.js';
export type { CheckFailure } from './settings/validation.js';

/** The plugin's module name, as the bundle patch declares it. */
const PACKAGE_NAME = '@huaweicloud/dsh-agentarts-memory';

/** The installed row id is also the Host settings namespace. */
export const ROW_ID = 'dsh-agentarts-memory';

/** The slot cell key: `<package name>#<row id>` (ui-plugin-manager contract). */
export const ROW_CONFIG_KEY = `${PACKAGE_NAME}#${ROW_ID}`;

/** The `plugins.bundle.config` cell key: the bundle's package name. */
export const BUNDLE_CONFIG_KEY = PACKAGE_NAME;

const LOCALE = 'agentarts.memory.settings';

/** The client build embeds the scoped stylesheet inside the module factory. */
declare const agentArtsClientCss: string;

export const inject = ['slots', 'configForms', 'locale', 'sessions', 'remote'];

export function apply(
  ctx: MemoryViewContext & {
    inject?(services: readonly string[], apply: (scope: MemoryViewContext) => void): unknown;
    configForms: { get: (namespace: string) => ConfigForm; describe?(): SettingsMirror };
    locale: {
      register: (
        namespace: string,
        dictionaries: Record<string, Record<CopyKey, string>>,
      ) => () => void;
    };
    sessions?: ClientSessions;
    remote?: ClientRemote;
  },
  config?: { desktopStorageStatus?: { get(): DesktopStorageStatus | undefined } },
): void {
  ctx.effect(() => ctx.locale.register(LOCALE, { en, zh }));
  ctx.effect(() => {
    if (typeof document === 'undefined' || !document.head) return () => {};
    const stylesheet = document.createElement('style');
    stylesheet.dataset.agentartsMemoryStyles = '';
    stylesheet.textContent = agentArtsClientCss;
    document.head.append(stylesheet);
    return () => stylesheet.remove();
  });
  // The bundle slot provides the view, while both contributions use the same live form.
  const form = ctx.configForms.get(ROW_ID);
  ctx.inject?.(['uiConversation'], (scope) => {
    registerMemoryViews(scope, {
      subscribe: form.subscribe.bind(form),
      getSnapshot: () => recallChoice(form.getSnapshot().value) === 'auto',
    });
  });

  // The sidebar storage-fault warning lives only while AgentArts storage is
  // (or may become) active: local JSONL never reports upstream faults, and
  // the inactive half must not poll the status route. Registration happens
  // synchronously here; registerStorageFault owns its own effect cleanup.
  const local = config?.desktopStorageStatus?.get()?.current === 'local';
  if (!local) {
    registerStorageFault({
      locale: LOCALE,
      sessions: ctx.sessions ?? {},
      slots: ctx.slots,
      effect: (install: () => () => void): void => {
        ctx.effect(install);
      },
    });
  }

  ctx.effect(() =>
    installSessionRefreshLifecycle({
      form,
      sessions: ctx.sessions ?? {},
      remote: ctx.remote,
      desktopStorageStatus: config?.desktopStorageStatus,
    }),
  );
  const mirror = ctx.configForms.describe?.();
  const settings = {
    // The shared form omits secrets. Read only DSH's presence flag from the
    // same mirror, so the mask never becomes a draft value or a mutation.
    hasSavedKey: () =>
      mirror
        ?.getSnapshot()
        .view?.namespaces.find((row) => row.ns === ROW_ID)
        ?.secrets?.some(({ path, set }) => set && path.length === 1 && path[0] === 'apiKey') ??
      false,
    subscribe: form.subscribe.bind(form),
    getSnapshot: form.getSnapshot.bind(form),
    mutate: form.mutate.bind(form),
  };
  ctx.slots.inject('plugins.bundle.config', () =>
    ctx.slots.register(
      {
        name: 'plugins.bundle.config',
        key: BUNDLE_CONFIG_KEY,
        locale: LOCALE,
        inject: () => settings,
      },
      MemoryRowConfig,
    ),
  );
  ctx.slots.inject('plugins.row.config', () =>
    ctx.slots.register(
      { name: 'plugins.row.config', key: ROW_CONFIG_KEY, locale: LOCALE, inject: () => settings },
      MemoryRowConfig,
    ),
  );
}
