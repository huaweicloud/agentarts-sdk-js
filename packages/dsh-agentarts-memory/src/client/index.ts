/** Shared settings panel for the bundle and its component row. */
import { resolveConfig, type RawMemoryConfig } from '../memory/memory-config.js';
import { DIALOGUE_EXTRACT_TYPES, EXTRACT_EVENT_TYPES } from '../shared/message-parts.js';
import {
  CHECK_PATH,
  CHECK_TIMEOUT_MS,
  CHECK_FIELDS,
  CHECK_ERRORS,
  DESKTOP_STORAGE_FIELD,
  STATUS_PATH,
  type CheckError,
  type DesktopStorageStatus,
} from '../shared/connection-check.js';
import { en, zh, type CopyKey, type Translate } from './locales.js';

/** The plugin's module name, as the bundle patch declares it. */
const PACKAGE_NAME = '@huaweicloud/dsh-agentarts-memory';

/** The installed row id is also the Host settings namespace. */
export const ROW_ID = 'dsh-agentarts-memory';

/** The slot cell key: `<package name>#<row id>` (ui-plugin-manager contract). */
export const ROW_CONFIG_KEY = `${PACKAGE_NAME}#${ROW_ID}`;

/** The `plugins.bundle.config` cell key: the bundle's package name. */
export const BUNDLE_CONFIG_KEY = PACKAGE_NAME;

const LOCALE = 'agentarts.memory.settings';

export interface FieldSpec {
  readonly key: string;
  readonly group: 'connection' | 'authentication' | 'credentials';
  readonly label: CopyKey;
  readonly hint?: CopyKey;
  readonly placeholder?: string;
  readonly inputMode?: 'url';
  readonly options?: Readonly<Record<string, CopyKey>>;
}

export const FIELDS: readonly FieldSpec[] = [
  { key: 'spaceId', group: 'connection', label: 'spaceId', hint: 'spaceIdHint' },
  {
    key: 'endpoint',
    group: 'connection',
    label: 'endpoint',
    hint: 'endpointHint',
    inputMode: 'url',
    placeholder: 'https://memory.cn-southwest-2.huaweicloud-agentarts.com',
  },
  {
    key: 'authType',
    group: 'authentication',
    label: 'authType',
    options: { API_KEY: 'apiKeyMethod', IAM: 'iamMethod' },
  },
  { key: 'apiKey', group: 'authentication', label: 'apiKey', hint: 'apiKeyHint' },
  {
    key: 'apiKeyEnv',
    group: 'credentials',
    label: 'apiKeyEnv',
    hint: 'apiKeyEnvHint',
    placeholder: 'HUAWEICLOUD_SDK_MEMORY_API_KEY',
  },
  {
    key: 'identity.mode',
    group: 'credentials',
    label: 'identityMode',
    options: { static: 'staticIdentity', provider: 'providerIdentity' },
  },
  {
    key: 'actorId',
    group: 'credentials',
    label: 'actorId',
    hint: 'actorIdHint',
    placeholder: 'dsh-user',
  },
  {
    key: 'assistantId',
    group: 'credentials',
    label: 'assistantId',
    hint: 'assistantIdHint',
    placeholder: 'dsh',
  },
];

const CONNECTION_FIELDS = new Set(FIELDS.map(field => field.key));
type DraftValue = string | boolean | readonly string[];

export type SettingsPathOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] };

type RecallChoice = 'auto' | 'tool' | 'off' | 'toolsOnly';

function recallChoice(value: Record<string, unknown> | undefined): RecallChoice {
  const { enabled, recall, tools } = resolveConfig(
    storedAt(value, 'memory') as RawMemoryConfig | undefined,
    {},
  );
  if (!enabled) return 'off';
  if (recall.mode === 'auto') return 'auto';
  if (!tools.enabled) return 'off';
  return recall.mode === 'tool' ? 'tool' : 'toolsOnly';
}

/** One mutation for the controls the user changed. */
export function buildOps(
  draft: Record<string, DraftValue>,
  stored?: Record<string, unknown>,
): SettingsPathOp[] {
  const ops: SettingsPathOp[] = [];
  const set = (key: string, value: unknown): void => {
    ops.push({ op: 'set', path: key.split('.'), value });
  };
  for (const key of [...FIELDS.map((field) => field.key), 'extract.enabled', 'extract.types']) {
    if (!Object.hasOwn(draft, key)) continue;
    // DSH marks even an empty secret string as set. Remove the field on clear.
    if (key === 'apiKey' && !String(draft[key]).trim()) ops.push({ op: 'unset', path: [key] });
    else set(key, draft[key]);
  }

  const recall = draft.recallChoice;
  if (recall !== undefined && recall !== recallChoice(stored)) {
    if (recall === 'off') set('memory.enabled', false);
    else if (recall === 'auto' || recall === 'tool') {
      set('memory.enabled', true);
      set('memory.recall.mode', recall);
      if (recall === 'tool') set('memory.tools.enabled', true);
    }
  }
  return ops;
}

function storedAt(value: Record<string, unknown> | undefined, key: string): unknown {
  let node: unknown = value;
  for (const part of key.split('.')) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

const eventLabels: Record<string, CopyKey> = {
  'user/message': 'userMessage',
  'assistant/message': 'assistantMessage',
  'tool/call': 'toolCall',
  'tool/result': 'toolResult',
};

const recallLabels: Record<RecallChoice, CopyKey> = {
  auto: 'recallAuto',
  tool: 'recallTool',
  off: 'recallOff',
  toolsOnly: 'recallToolsOnly',
};

const recallHints: Record<RecallChoice, CopyKey> = {
  auto: 'recallAutoHint',
  tool: 'recallToolHint',
  off: 'recallOffHint',
  toolsOnly: 'recallToolsOnlyHint',
};

/** Show the configured destination without implying a successful connection. */
export function summaryLine(value: Record<string, unknown> | undefined, t: Translate): string {
  if (value === undefined) return '';
  const space = storedAt(value, 'spaceId');
  return space && storedAt(value, 'endpoint') ? `${t('spaceId')} · ${space}` : t('unconfigured');
}

interface ReactSurface {
  createElement(
    type: unknown,
    props: Record<string, unknown> | null,
    ...children: unknown[]
  ): unknown;
  useId(): string;
  useState<S>(initial: S): [S, (value: S | ((previous: S) => S)) => void];
  useSyncExternalStore<S>(subscribe: (listener: () => void) => () => void, getSnapshot: () => S): S;
}

declare const require: (id: string) => unknown;
/** The client build embeds the scoped stylesheet inside the module factory. */
declare const memorySettingsCss: string;

interface ConfigSnapshot {
  status: 'loading' | 'ready' | 'unavailable';
  value: Record<string, unknown> | undefined;
  revision: number | undefined;
  writable: boolean;
}

interface ConfigForm {
  getSnapshot(): ConfigSnapshot;
  subscribe(listener: () => void): () => void;
  mutate(ops: readonly SettingsPathOp[], revision?: number): Promise<boolean>;
}

// Use the same relative URL and optional shell transport as DSH's built-in
// upload routes. Only the Host can resolve a redacted key or IAM credentials.
async function checkConnection(draft: Record<string, DraftValue>): Promise<CheckError | undefined> {
  const page = globalThis as typeof globalThis & {
    document: { baseURI: string };
    __DSH_TRANSPORT__?: { fetch?: typeof fetch };
  };
  const changes = Object.fromEntries(
    CHECK_FIELDS.filter((key) => Object.hasOwn(draft, key)).map((key) => [key, draft[key]]),
  );
  const send =
    page.__DSH_TRANSPORT__?.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  try {
    const response = await send(new URL(CHECK_PATH.slice(1), page.document.baseURI).href, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(changes),
      redirect: 'error',
      mode: 'same-origin',
      signal,
    });
    if (!response.ok) throw new Error('Connection check unavailable');
    const result = (await response.json()) as { ok?: boolean; error?: CheckError };
    if (signal.aborted) return 'checkTimeout';
    if (result.ok === true) return undefined;
    return result.error && CHECK_ERRORS.includes(result.error) ? result.error : 'checkFailed';
  } catch (error) {
    if (signal.aborted) return 'checkTimeout';
    throw error;
  }
}

interface SettingsMirror {
  getSnapshot(): {
    view?: {
      namespaces: readonly {
        ns: string;
        secrets?: readonly { path: readonly string[]; set: boolean }[];
      }[];
    };
  };
}

type FormProps = ConfigForm & { hasSavedKey(): boolean };
type SettingsProps = FormProps & { view: 'summary' | 'page'; t: Translate };

function MemoryRowConfig(props: SettingsProps): unknown {
  const react = require('react') as ReactSurface;
  const { Button, Switch } = require('@deepseek-ai/dsh-client-ui-primitives/client') as {
    Button: unknown;
    Switch: unknown;
  };
  const { t } = props;
  const h = react.createElement;
  const id = react.useId();
  const [draft, setDraft] = react.useState<Record<string, DraftValue>>({});
  const [showKey, setShowKey] = react.useState(false);
  const [saving, setSaving] = react.useState(false);
  const [feedback, setFeedback] = react.useState<
    'saved' | 'savedLocally' | 'restartSaved' | 'refused' | 'failed' | CheckError | undefined
  >(undefined);
  const state = react.useSyncExternalStore(props.subscribe, props.getSnapshot);
  const value = state.value;

  if (props.view === 'summary') return h('span', null, summaryLine(value, t));

  const stylesheet = h('style', null, memorySettingsCss);
  if (state.status !== 'ready') {
    return h(
      'div',
      { 'data-agentarts-memory-settings': '' },
      stylesheet,
      h(
        'p',
        { className: 'memory-hint', role: 'status' },
        t(state.status === 'loading' ? 'loading' : 'unavailable'),
      ),
    );
  }

  const disabled = saving || !state.writable;
  const current = (key: string): unknown => draft[key] ?? storedAt(value, key);
  const edit = (key: string, next: DraftValue): void => {
    if (key === 'authType' || (key === 'apiKey' && !next)) setShowKey(false);
    setDraft((previous) => ({ ...previous, [key]: next }));
    setFeedback(undefined);
  };
  const iam = current('authType') === 'IAM';
  const provider = current('identity.mode') === 'provider';
  const keyStored = props.hasSavedKey() || Boolean(storedAt(value, 'apiKey'));
  const keyStagedForRemoval = keyStored && draft.apiKey === '';

  const desktop = storedAt(value, 'desktopStorageStatus') as DesktopStorageStatus | undefined;
  const nextStorage = current(DESKTOP_STORAGE_FIELD) === 'local' ? 'local' : 'agentarts';
  const ops = buildOps(draft, value);
  if (desktop && (
    Object.hasOwn(draft, DESKTOP_STORAGE_FIELD) ||
    (ops.length > 0 && storedAt(value, DESKTOP_STORAGE_FIELD) === undefined)
  )) {
    ops.push({ op: 'set', path: [DESKTOP_STORAGE_FIELD], value: nextStorage });
  }
  const save = async (event: { preventDefault(): void }): Promise<void> => {
    event.preventDefault();
    if (ops.length === 0 || disabled) return;
    setShowKey(false);
    setSaving(true);
    setFeedback(undefined);
    try {
      const checkCloud = !desktop || nextStorage === 'agentarts';
      const error = checkCloud ? await checkConnection(draft) : undefined;
      if (error) {
        setFeedback(error);
        return;
      }
      const accepted = await props.mutate(ops, state.revision);
      const committed = props.getSnapshot();
      const applied = committed.revision !== state.revision
        ? storedAt(committed.value, 'desktopStorageStatus') as DesktopStorageStatus | undefined
        : undefined;
      const restart = applied?.restartRequired ?? (desktop && (nextStorage !== desktop.current ||
        (desktop.current === 'agentarts' && ops.some(op => CONNECTION_FIELDS.has(op.path.join('.'))))));
      setFeedback(accepted ? (restart ? 'restartSaved' : checkCloud ? 'saved' : 'savedLocally') : 'refused');
      if (accepted) setDraft({});
    } catch {
      setFeedback('failed');
    } finally {
      setSaving(false);
    }
  };

  const renderField = (spec: FieldSpec): unknown => {
    const fieldId = `${id}-${spec.key}`;
    const hintId = `${fieldId}-hint`;
    const isKey = spec.key === 'apiKey';
    const required = spec.key === 'spaceId' || spec.key === 'endpoint' || isKey;
    const hintKey =
      isKey && keyStagedForRemoval
        ? 'apiKeyRemoved'
        : spec.key === 'identity.mode' && provider
          ? 'providerHint'
          : spec.hint;
    const label = t(spec.label);
    const hint = hintKey ? h('p', { id: hintId, className: 'memory-hint' }, t(hintKey)) : null;

    const controlProps = {
      id: fieldId,
      name: spec.key,
      value: String(isKey ? (draft.apiKey ?? '') : (current(spec.key) ?? '')),
      disabled,
      'aria-required': required || undefined,
      'aria-describedby': hintKey && hintId,
      onChange: (event: { currentTarget: { value: string } }): void =>
        edit(spec.key, event.currentTarget.value),
    };
    const control = spec.options
      ? h(
          'select',
          controlProps,
          ...Object.entries(spec.options).map(([value, label]) =>
            h('option', { key: value, value }, t(label)),
          ),
        )
      : h('input', {
          ...controlProps,
          type: isKey && !showKey ? 'password' : 'text',
          inputMode: spec.inputMode,
          placeholder:
            isKey && keyStored && !keyStagedForRemoval ? t('apiKeySaved') : spec.placeholder,
          autoComplete: isKey ? 'new-password' : 'off',
          spellCheck: false,
          autoCapitalize: 'off',
        });
    return h(
      'div',
      { key: spec.key, className: 'memory-field', 'data-field': spec.key },
      h(
        'div',
        { className: 'memory-label' },
        h(
          'label',
          { htmlFor: fieldId },
          label,
          required ? h('span', { className: 'memory-required', 'aria-hidden': true }, ' *') : null,
        ),
        isKey && keyStored && !keyStagedForRemoval
          ? h(
              Button,
              {
                type: 'button',
                variant: 'ghost',
                size: 'sm',
                disabled,
                onClick: () => edit('apiKey', ''),
              },
              t('removeKey'),
            )
          : null,
      ),
      isKey
        ? h(
            'div',
            { className: 'memory-key-input' },
            control,
            h(
              'button',
              {
                type: 'button',
                className: 'memory-key-toggle',
                disabled: disabled || !draft.apiKey,
                'aria-label': t(showKey ? 'hideKey' : 'showKey'),
                title: t(showKey ? 'hideKey' : 'showKey'),
                'aria-controls': fieldId,
                'aria-pressed': showKey,
                onClick: () => setShowKey((visible) => !visible),
              },
              h(
                'svg',
                {
                  viewBox: '0 0 24 24',
                  width: 18,
                  height: 18,
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 1.8,
                  strokeLinecap: 'round',
                  'aria-hidden': true,
                },
                h('path', { d: 'M2 12Q6 5 12 5T22 12Q18 19 12 19T2 12Z' }),
                h('circle', { cx: 12, cy: 12, r: 3 }),
                showKey ? h('path', { d: 'M3 3L21 21' }) : null,
              ),
            ),
          )
        : control,
      hint,
    );
  };

  const envEnabled = storedAt(value, 'extractionEnvironment.enabled');
  const envTypes = storedAt(value, 'extractionEnvironment.types');
  const extracting = (envEnabled ?? current('extract.enabled')) !== false;
  const configuredTypes = envTypes ?? current('extract.types');
  const selectedTypes: readonly string[] = Array.isArray(configuredTypes)
    ? configuredTypes
    : DIALOGUE_EXTRACT_TYPES;
  const includeTools = EXTRACT_EVENT_TYPES.every((type) => selectedTypes.includes(type));
  const dialogueOnly =
    DIALOGUE_EXTRACT_TYPES.every((type) => selectedTypes.includes(type)) &&
    selectedTypes.every((type) => type === 'user/message' || type === 'assistant/message');
  const customExtraction = !includeTools && !dialogueOnly;
  const extractHint =
    typeof envEnabled === 'boolean'
      ? 'extractEnabledEnvironment'
      : customExtraction
        ? undefined
        : 'extractHint';
  const extraction = h(
    'section',
    { className: 'memory-section', 'aria-labelledby': `${id}-extraction` },
    h('h4', { id: `${id}-extraction` }, t('extraction')),
    h(
      'div',
      { className: 'memory-toggle' },
      h(
        'div',
        null,
        h('span', { className: 'memory-option-title' }, t('extractEnabled')),
        extractHint
          ? h('p', { className: 'memory-hint', id: `${id}-extract-hint` }, t(extractHint))
          : null,
      ),
      h(Switch, {
        label: t('extractEnabled'),
        describedBy: extractHint ? `${id}-extract-hint` : undefined,
        checked: extracting,
        disabled: disabled || typeof envEnabled === 'boolean',
        onChange: (checked: boolean) => edit('extract.enabled', checked),
      }),
    ),
    customExtraction
      ? h(
          'div',
          { className: 'memory-current-rule' },
          h(
            'p',
            { className: 'memory-hint' },
            t(Array.isArray(envTypes) ? 'extractTypesEnvironment' : 'currentExtraction'),
            ' · ',
            selectedTypes.length
              ? selectedTypes.map((type) => t(eventLabels[type]!)).join(t('listSeparator'))
              : t('emptyExtraction'),
          ),
          !Array.isArray(envTypes) && extracting
            ? h(
                Button,
                {
                  type: 'button',
                  variant: 'outline',
                  size: 'sm',
                  disabled,
                  onClick: () => edit('extract.types', DIALOGUE_EXTRACT_TYPES),
                },
                t('useDialogueExtraction'),
              )
            : null,
        )
      : extracting
        ? h(
            'div',
            { className: 'memory-include-tools' },
            h(
              'label',
              null,
              h('input', {
                type: 'checkbox',
                checked: includeTools,
                disabled: disabled || Array.isArray(envTypes),
                'aria-describedby': `${id}-tools-hint`,
                onChange: (event: { currentTarget: { checked: boolean } }) =>
                  edit(
                    'extract.types',
                    event.currentTarget.checked ? EXTRACT_EVENT_TYPES : DIALOGUE_EXTRACT_TYPES,
                  ),
              }),
              t('includeToolExtraction'),
            ),
            h(
              'p',
              { className: 'memory-hint', id: `${id}-tools-hint` },
              t(Array.isArray(envTypes) ? 'extractTypesEnvironment' : 'toolExtractionHint'),
            ),
          )
        : null,
  );

  const savedRecall = recallChoice(value);
  const recall = (draft.recallChoice ?? savedRecall) as RecallChoice;
  const recallSection = h(
    'section',
    { className: 'memory-section', 'aria-labelledby': `${id}-recall` },
    h('h4', { id: `${id}-recall` }, t('recall')),
    h(
      'div',
      { className: 'memory-field' },
      h(
        'label',
        { htmlFor: `${id}-recall-choice`, className: 'memory-option-title' },
        t('recallMode'),
      ),
      h(
        'select',
        {
          id: `${id}-recall-choice`,
          name: 'recallChoice',
          disabled,
          value: recall,
          'aria-describedby': `${id}-recall-hint`,
          onChange: (event: { currentTarget: { value: string } }) =>
            edit('recallChoice', event.currentTarget.value),
        },
        ...Object.entries(recallLabels)
          .filter(([choice]) => choice !== 'toolsOnly' || savedRecall === 'toolsOnly')
          .map(([choice, label]) => h('option', { key: choice, value: choice }, t(label))),
      ),
      h('p', { className: 'memory-hint', id: `${id}-recall-hint` }, t(recallHints[recall])),
    ),
  );

  const group = (name: 'connection' | 'authentication', fields: readonly FieldSpec[]): unknown =>
    h(
      'section',
      { className: 'memory-section', 'data-section': name, 'aria-labelledby': `${id}-${name}` },
      h('h4', { id: `${id}-${name}` }, t(name)),
      h(
        'div',
        { className: 'memory-pair' },
        ...fields.map(renderField),
        name === 'authentication' && iam
          ? h('p', { className: 'memory-hint memory-iam' }, t('iamHint'))
          : null,
      ),
    );

  return h(
    'form',
    { 'data-agentarts-memory-settings': '', onSubmit: save },
    stylesheet,
    !state.writable ? h('p', { className: 'memory-notice', role: 'status' }, t('readOnly')) : null,
    desktop ? h('div', { className: 'memory-field' },
      h('label', { htmlFor: `${id}-storage` }, t('desktopStorage')),
      h('select', {
        id: `${id}-storage`,
        name: DESKTOP_STORAGE_FIELD,
        disabled,
        value: nextStorage,
        onChange: (event: { currentTarget: { value: string } }) =>
          edit(DESKTOP_STORAGE_FIELD, event.currentTarget.value),
      },
      h('option', { value: 'agentarts' }, t('cloudStorage')),
      h('option', { value: 'local' }, t('localStorage'))),
      h('p', { className: 'memory-hint' },
        t(desktop.current === 'local' ? 'usingLocalStorage' : 'usingCloudStorage')),
      desktop.restartRequired && feedback !== 'restartSaved'
        ? h('p', { className: 'memory-notice', role: 'status' }, t('restartPending'))
        : null,
    ) : null,
    !storedAt(value, 'spaceId') || !storedAt(value, 'endpoint')
      ? h('p', { className: 'memory-notice' }, t('setup'))
      : null,
    group(
      'connection',
      FIELDS.filter((f) => f.group === 'connection'),
    ),
    group(
      'authentication',
      FIELDS.filter((f) => f.group === 'authentication' && (!iam || f.key !== 'apiKey')),
    ),
    h(
      'details',
      { className: 'memory-advanced' },
      h(
        'summary',
        null,
        t('advanced'),
        ' ',
        h('span', { className: 'memory-hint' }, t('advancedHint')),
      ),
      h(
        'div',
        { className: 'memory-policy-groups' },
        extraction,
        recallSection,
        h(
          'details',
          { className: 'memory-credentials' },
          h('summary', null, t('credentials')),
          h(
            'div',
            { className: 'memory-advanced-grid' },
            ...FIELDS.filter(
              (field) =>
                field.group === 'credentials' &&
                (!iam || field.key !== 'apiKeyEnv') &&
                (!provider || field.key !== 'actorId'),
            ).map(renderField),
          ),
        ),
      ),
    ),
    h(
      'div',
      { className: 'memory-actions' },
      h(
        Button,
        {
          type: 'submit',
          variant: 'primary',
          size: 'md',
          disabled: disabled || ops.length === 0,
        },
        t(saving ? 'saving' : 'save'),
      ),
      h(
        'p',
        {
          className: 'memory-hint',
          role: 'status',
          'data-error': feedback && !['saved', 'savedLocally', 'restartSaved'].includes(feedback) ? '' : undefined,
        },
        feedback ? t(feedback) : '',
      ),
    ),
  );
}

interface ClientSessions {
  refresh?: () => Promise<void>;
  list?: { getSnapshot?: () => { phase?: string } };
}

interface ClientRemote {
  $on?: (event: string, listener: (...args: any[]) => void) => () => void;
}

export const inject = ['slots', 'configForms', 'locale', 'sessions', 'remote'];

/** How long a config save waits for delayed persistence wiring before refreshing again. */
const WIRING_RETRY_MS = 1200;
/**
 * Bounds for the readiness watch. The host releases a previous
 * sessionPersistence registration within 10s (`waitForPersistenceRelease`),
 * so a first save's handoff can legitimately outlast the wiring retry.
 */
const HANDOFF_WAIT_MS = 10_000;
const READINESS_POLL_MS = 250;
const READINESS_PROBE_TIMEOUT_MS = 1500;

type Readiness = 'ready' | 'pending' | 'absent';

// Probe the plugin's own owner-only status route with the same transport the
// settings check uses. `absent` (404) means the plugin's server half is not
// loaded: there is nothing to wait for, so the watcher stops.
async function probePersistenceStatus(): Promise<Readiness> {
  const page = globalThis as typeof globalThis & {
    document: { baseURI: string };
    __DSH_TRANSPORT__?: { fetch?: typeof fetch };
  };
  const send =
    page.__DSH_TRANSPORT__?.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  try {
    const response = await send(new URL(STATUS_PATH.slice(1), page.document.baseURI).href, {
      method: 'GET',
      redirect: 'error',
      mode: 'same-origin',
      signal: AbortSignal.timeout(READINESS_PROBE_TIMEOUT_MS),
    });
    if (response.status === 404) return 'absent';
    if (!response.ok) return 'pending';
    const result = (await response.json().catch(() => null)) as { ready?: boolean } | null;
    return result?.ready === true ? 'ready' : 'pending';
  } catch {
    return 'pending';
  }
}

export function apply(ctx: {
  slots: {
    inject: (name: string, register: () => unknown) => unknown;
    register: (
      options: { name: string; key: string; locale: string; inject: () => FormProps },
      component: typeof MemoryRowConfig,
    ) => unknown;
  };
  configForms: { get: (namespace: string) => ConfigForm; describe?(): SettingsMirror };
  locale: {
    register: (
      namespace: string,
      dictionaries: Record<string, Record<CopyKey, string>>,
    ) => () => void;
  };
  sessions?: ClientSessions;
  remote?: ClientRemote;
  effect: (install: () => () => void) => unknown;
}, config?: { desktopStorageStatus?: { get(): DesktopStorageStatus | undefined } }): void {
  ctx.effect(() => ctx.locale.register(LOCALE, { en, zh }));

  // Installing or saving this plugin can replace the Host's sessionPersistence
  // service (JSONL <-> AgentArts), and saving a new Space/identity changes the
  // visible session set. The open Workspaces list keeps the previous backend's
  // rows until the client re-requests session.list, so refresh it when the
  // host announces a plugin change, this plugin's settings change, or this
  // plugin's client half arrives after the initial list was already loaded.
  ctx.effect(() => {
    // Desktop's provider is selected before startup and settings saves cannot
    // replace it or change its session scope. Let DSH own its subscriptions.
    const desktop = () => config?.desktopStorageStatus?.get() !== undefined ||
      'dshDesktop' in globalThis;
    if (desktop()) return () => {};
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const wakes = new Set<() => void>();
    let disposed = false;
    // DSH 0.4.0-rc.1's SessionManager.refreshList() reuses an in-flight pull
    // (`listInflight`), so a refresh issued while an older request is still
    // pending simply JOINS it: a Space switch mid-pull would keep showing the
    // previous backend's rows no matter how often refresh() is called. Track
    // the NEED for a reload instead: the runner awaits the current pull, and
    // every need registered while it waits collapses into exactly one more
    // independent pull once that pull has settled.
    let need = false;
    let running = false;
    const requestRefresh = (): void => {
      if (disposed || desktop()) return;
      need = true;
      void runRefresh();
    };
    const runRefresh = async (): Promise<void> => {
      if (running || disposed) return;
      running = true;
      try {
        while (need && !disposed) {
          need = false;
          const sessions = ctx.sessions;
          if (typeof sessions?.refresh !== 'function') return;
          try {
            await Promise.resolve(sessions.refresh.call(sessions));
          } catch {
            // A failed refresh leaves the current list; the next change retries.
          }
        }
      } finally {
        running = false;
      }
    };
    // A first save's persistence handoff can outlast the wiring retry: the
    // host waits (up to 10s) for the previous sessionPersistence to release,
    // and every list pull before that moment returns the interim set. Poll
    // the plugin's owner-only status route until its own service reports
    // mounted, then reload once. Bounded, merged with any concurrent watch,
    // and cancelled by disposal.
    let watching = false;
    // The live loop reads this MUTABLE deadline: a save landing inside a
    // running watch renews it to now + HANDOFF_WAIT_MS, so the save's own
    // handoff gets a full observation window instead of the tail of the
    // round that was already running when it arrived.
    let watchDeadline = 0;
    const watchReadiness = (): void => {
      if (disposed || desktop()) return;
      watchDeadline = Date.now() + HANDOFF_WAIT_MS;
      if (watching) return;
      watching = true;
      void (async () => {
        for (;;) {
          while (!disposed && Date.now() < watchDeadline) {
            const state = await probePersistenceStatus();
            if (disposed) return;
            if (state === 'ready') {
              requestRefresh();
              return;
            }
            if (state === 'absent') return;
            await sleep(READINESS_POLL_MS);
          }
          // The last probe ran a full poll interval before the deadline: a
          // handoff that completed in that gap (still inside the host's
          // window) would otherwise go unobserved and the list would keep
          // the interim rows. One final bounded probe closes the gap.
          if (disposed) return;
          const final = await probePersistenceStatus();
          if (disposed) return;
          if (final === 'ready') {
            requestRefresh();
            return;
          }
          if (final === 'absent') return;
          // The final probe was in flight when a save renewed the window:
          // keep watching instead of dropping the renewal.
          if (Date.now() < watchDeadline) continue;
          return;
        }
      })().finally(() => {
        watching = false;
      });
    };
    const sleep = (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        const wake = () => {
          timers.delete(timer);
          wakes.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, ms);
        timers.add(timer);
        wakes.add(wake);
      });
    const schedule = (delayMs: number): void => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        requestRefresh();
      }, delayMs);
      timers.add(timer);
    };
    // Hot-load: the initial list pull may still be pending — if it was served
    // by the previous backend it settles with that backend's rows, so a
    // reload must be REQUESTED (the runner joins the pending pull and pulls
    // again once it settles), never skipped on the list's phase.
    requestRefresh();
    watchReadiness();
    const disposers: Array<() => void> = [];
    const remote = ctx.remote;
    if (typeof remote?.$on === 'function') {
      disposers.push(
        remote.$on('plugin-manager/changed', () => {
          requestRefresh();
          watchReadiness();
        }),
        remote.$on('settings/document-updated', (namespace: string) => {
          if (namespace !== ROW_ID) return;
          requestRefresh();
          // The host wires persistence asynchronously after the saved config
          // commits; refresh again once that wiring has had time to land.
          schedule(WIRING_RETRY_MS);
          // A first save's handoff can take far longer than the retry: watch
          // the plugin's own readiness and reload when it reports mounted.
          watchReadiness();
        }),
      );
    }
    return () => {
      disposed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const wake of [...wakes]) wake();
      wakes.clear();
      for (const dispose of disposers) dispose();
    };
  });
  // The bundle slot provides the view, while both contributions use the same live form.
  const form = ctx.configForms.get(ROW_ID);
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
