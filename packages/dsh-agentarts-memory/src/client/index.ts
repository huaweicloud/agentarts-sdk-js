/** Shared settings panel for the bundle and its component row. */
import { resolveConfig, type RawMemoryConfig } from '../memory/memory-config.js';
import { DIALOGUE_EXTRACT_TYPES, EXTRACT_EVENT_TYPES } from '../shared/message-parts.js';
import {
  CHECK_PATH,
  CLIENT_TIMEOUT_MS,
  CHECK_FIELDS,
  CHECK_ERRORS,
  DESKTOP_STORAGE_FIELD,
  SETTING_POLICIES,
  STATUS_PATH,
  needsValidation,
  type CheckError,
  type DesktopStorageStatus,
} from '../shared/connection-check.js';
import { en, zh, type CopyKey, type Translate } from './locales.js';
import { createSessionRefreshLoop } from './session-directory.js';
import css from './AgentArtsSettings.module.css';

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

/**
 * Whether a draft value changes the effective stored configuration. A save
 * must not write values that are already in effect: an unchanged field would
 * re-run its policy (for storage, restart) for nothing, and a policy-only
 * save on an env-configured profile must not pin the storage field.
 */
function unchangedValue(key: string, next: unknown, stored: Record<string, unknown> | undefined): boolean {
  const saved = storedAt(stored, key);
  // The shared form never carries the secret: any non-empty key draft is new.
  if (key === 'apiKey') return false;
  if (key === 'extract.enabled') return (saved ?? true) === next;
  if (key === 'extract.types')
    return JSON.stringify(Array.isArray(saved) ? saved : DIALOGUE_EXTRACT_TYPES) === JSON.stringify(next);
  const spec = FIELDS.find((field) => field.key === key);
  if (spec?.options) return (saved ?? Object.keys(spec.options)[0]) === next;
  if (Array.isArray(next) || Array.isArray(saved)) return JSON.stringify(saved) === JSON.stringify(next);
  return (saved ?? '') === (next ?? '');
}

/** One mutation per control the user actually changed. */
export function buildOps(
  draft: Record<string, DraftValue>,
  stored?: Record<string, unknown>,
): SettingsPathOp[] {
  const ops: SettingsPathOp[] = [];
  const set = (key: string, value: unknown): void => {
    ops.push({ op: 'set', path: key.split('.'), value });
  };
  // Hidden controls never submit: a field the final authType or identity mode
  // hides stays as the user left it (a draft or a staged removal is only
  // submitted once its control is visible again).
  const authType = String(draft.authType ?? storedAt(stored, 'authType') ?? 'API_KEY');
  const identityMode = String(draft['identity.mode'] ?? storedAt(stored, 'identity.mode') ?? 'static');
  const hidden = (key: string): boolean =>
    (authType === 'IAM' && (key === 'apiKey' || key === 'apiKeyEnv')) ||
    (identityMode === 'provider' && key === 'actorId');
  for (const key of [...FIELDS.map((field) => field.key), 'extract.enabled', 'extract.types']) {
    if (!Object.hasOwn(draft, key)) continue;
    if (hidden(key)) continue;
    if (unchangedValue(key, draft[key], stored)) continue;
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
// The client budget leaves the host its own server-side window (plus cleanup
// time) instead of racing it to the wire.
export interface CheckFailure {
  readonly error: CheckError;
  /** Probe id of a failed cleanup; only ever a host-verified `dsh-check-UUID`. */
  readonly probeId?: string;
}

const PROBE_ID = /^dsh-check-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The changed check fields of the ops a validated save is about to write. */
function checkPayload(ops: readonly SettingsPathOp[]): Record<string, string> {
  const changes: Record<string, string> = {};
  for (const op of ops) {
    const key = op.path.join('.');
    if (!CHECK_FIELDS.includes(key as (typeof CHECK_FIELDS)[number])) continue;
    // An unset apiKey crosses the wire as an explicit clear (empty string).
    changes[key] = op.op === 'unset' ? '' : String(op.value ?? '');
  }
  return changes;
}

async function checkConnection(changes: Record<string, string>): Promise<CheckFailure | undefined> {
  const page = globalThis as typeof globalThis & {
    document: { baseURI: string };
    __DSH_TRANSPORT__?: { fetch?: typeof fetch };
  };
  const send =
    page.__DSH_TRANSPORT__?.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const signal = AbortSignal.timeout(CLIENT_TIMEOUT_MS);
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
  const {
    Button,
    Switch,
    IconChevronDownOutlineRegular,
    IconEyeOutlineRegular,
    IconEyeOffOutlineRegular,
    IconWarningOutlineRegular,
  } = require('@deepseek-ai/dsh-client-ui-primitives/client') as {
    Button: unknown;
    Switch: unknown;
    IconChevronDownOutlineRegular: unknown;
    IconEyeOutlineRegular: unknown;
    IconEyeOffOutlineRegular: unknown;
    IconWarningOutlineRegular: unknown;
  };
  const { t } = props;
  const h = react.createElement;
  const id = react.useId();
  const [draft, setDraft] = react.useState<Record<string, DraftValue>>({});
  const [showKey, setShowKey] = react.useState(false);
  const [saving, setSaving] = react.useState(false);
  const [feedback, setFeedback] = react.useState<
    'saved' | 'refused' | 'failed' | undefined
  >(undefined);
  const [failure, setFailure] = react.useState<CheckFailure | undefined>(undefined);
  const state = react.useSyncExternalStore(props.subscribe, props.getSnapshot);
  const value = state.value;

  if (props.view === 'summary') return h('span', null, summaryLine(value, t));

  const stylesheet = h('style', null, memorySettingsCss);
  if (state.status !== 'ready') {
    return h(
      'div',
      { className: css.settings, 'data-agentarts-memory-settings': '' },
      stylesheet,
      h(
        'p',
        { className: css.hint, role: 'status' },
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
    setFailure(undefined);
  };
  const iam = current('authType') === 'IAM';
  const provider = current('identity.mode') === 'provider';
  const keyStored = props.hasSavedKey() || Boolean(storedAt(value, 'apiKey'));
  const keyStagedForRemoval = keyStored && draft.apiKey === '';

  const desktop = storedAt(value, 'desktopStorageStatus') as DesktopStorageStatus | undefined;
  const nextStorage = desktop && current(DESKTOP_STORAGE_FIELD) === 'local' ? 'local' : 'agentarts';
  const ops = buildOps(draft, value);
  const storedStorage = storedAt(value, DESKTOP_STORAGE_FIELD);
  const choosingStorage = Object.hasOwn(draft, DESKTOP_STORAGE_FIELD) &&
    nextStorage !== (storedStorage ?? 'agentarts');
  const activating = desktop?.current === 'local' && storedStorage === undefined &&
    needsValidation(ops.map(op => op.path.join('.')), nextStorage);
  if (desktop && (choosingStorage || activating)) {
    ops.push({ op: 'set', path: [DESKTOP_STORAGE_FIELD], value: nextStorage });
  }
  const paths = ops.map(op => op.path.join('.'));
  const validated = needsValidation(paths, nextStorage);
  const restartPending = desktop?.restartRequired ?? storedAt(value, 'restartRequired') === true;
  // A save's effect category: the topmost policy among the changed paths and
  // the storage target decides the hint, so the form never claims more effect
  // than the save actually has.
  const targetLocal = nextStorage === 'local';
  const saveApplies = (apply: string): boolean =>
    paths.some(path =>
      SETTING_POLICIES[path as keyof typeof SETTING_POLICIES]?.apply === apply);
  const savedHintKey = (): CopyKey => {
    if (saveApplies('restart')) return 'restartSavedHint';
    if (targetLocal) return 'localSavedHint';
    if (saveApplies('validated-live')) return 'validateHint';
    return 'liveHint';
  };
  const save = async (event: { preventDefault(): void }): Promise<void> => {
    event.preventDefault();
    if (ops.length === 0 || disabled) return;
    setShowKey(false);
    setSaving(true);
    setFeedback(undefined);
    setFailure(undefined);
    try {
      const failure = validated ? await checkConnection(checkPayload(ops)) : undefined;
      if (failure) {
        setFailure(failure);
        return;
      }
      const accepted = await props.mutate(ops, state.revision);
      setFeedback(accepted ? 'saved' : 'refused');
      if (accepted) setDraft({});
    } catch {
      setFeedback('failed');
    } finally {
      setSaving(false);
    }
  };

  const invalidField =
    failure?.error === 'missingSpace'
      ? 'spaceId'
      : failure?.error === 'missingEndpoint' || failure?.error === 'invalidEndpoint'
        ? 'endpoint'
        : failure?.error === 'missingKey' && !iam
          ? 'apiKey'
          : undefined;
  const discardKeyDraft = (): void => {
    setShowKey(false);
    setDraft(({ apiKey: _removed, ...rest }) => rest);
    setFeedback(undefined);
    setFailure(undefined);
  };
  const select = (props: Record<string, unknown>, ...options: unknown[]): unknown => {
    const control = h('select', { ...props, className: css.control }, ...options);
    return IconChevronDownOutlineRegular
      ? h(
          'span',
          { className: css.select },
          control,
          h(IconChevronDownOutlineRegular, { size: 14 }),
        )
      : control;
  };
  const renderField = (spec: FieldSpec): unknown => {
    const fieldId = `${id}-${spec.key}`;
    const hintId = `${fieldId}-hint`;
    const isKey = spec.key === 'apiKey';
    const invalid = invalidField === spec.key;
    const required = spec.key === 'spaceId' || spec.key === 'endpoint' || isKey;
    const hintKey =
      isKey && keyStagedForRemoval
        ? 'apiKeyRemoved'
        : isKey && keyStored
          ? 'apiKeyReplaceHint'
          : spec.key === 'identity.mode' && provider
            ? 'providerHint'
            : spec.hint;
    const hint = hintKey
      ? h('p', { id: hintId, className: css.hint }, t(hintKey))
      : null;
    const fieldValue = isKey
      ? (draft.apiKey ?? '')
      : (current(spec.key) ?? Object.keys(spec.options ?? {})[0] ?? '');
    const controlProps = {
      id: fieldId,
      name: spec.key,
      value: String(fieldValue),
      disabled,
      'aria-required': required || undefined,
      'aria-invalid': invalid || undefined,
      'aria-describedby': invalid ? `${hintId} ${id}-feedback` : hintKey && hintId,
      onChange: (event: { currentTarget: { value: string } }): void => {
        const next = event.currentTarget.value;
        if (isKey && next === '') discardKeyDraft();
        else edit(spec.key, next);
      },
    };
    const control = spec.options
      ? select(
          controlProps,
          ...Object.entries(spec.options).map(([value, label]) =>
            h('option', { key: value, value }, t(label)),
          ),
        )
      : h('input', {
          ...controlProps,
          className: isKey ? css.keyValue : css.control,
          type: isKey && !showKey ? 'password' : 'text',
          inputMode: spec.inputMode,
          placeholder:
            isKey && keyStored && !keyStagedForRemoval ? t('apiKeySaved') : spec.placeholder,
          autoComplete: isKey ? 'new-password' : 'off',
          spellCheck: false,
          autoCapitalize: 'off',
        });
    const eyeIcon = showKey ? IconEyeOffOutlineRegular : IconEyeOutlineRegular;
    return h(
      'div',
      { key: spec.key, className: css.field, 'data-field': spec.key },
      h(
        'label',
        { className: css.label, htmlFor: fieldId },
        t(spec.label),
        required ? h('span', { className: css.required, 'aria-hidden': true }, ' *') : null,
      ),
      isKey
        ? h(
            'div',
            { className: css.keyInput, 'data-invalid': invalid || undefined, 'data-disabled': disabled || undefined },
            control,
            h(
              Button,
              {
                type: 'button',
                variant: 'ghost',
                size: 'sm',
                className: css.keyToggle,
                disabled: disabled || !draft.apiKey,
                'aria-label': t(showKey ? 'hideKey' : 'showKey'),
                'aria-controls': fieldId,
                onClick: () => setShowKey((visible) => !visible),
              },
              eyeIcon ? h(eyeIcon, { size: 16 }) : t(showKey ? 'hideKey' : 'showKey'),
            ),
          )
        : control,
      isKey && keyStored
        ? h(
            'div',
            { className: css.fieldActions },
            hint,
            h(
              Button,
              {
                type: 'button',
                variant: 'ghost',
                size: 'sm',
                className: css.keyAction,
                disabled,
                'aria-describedby': hintId,
                onClick: keyStagedForRemoval ? discardKeyDraft : () => edit('apiKey', ''),
              },
              t(keyStagedForRemoval ? 'undoKeyRemoval' : 'removeKey'),
            ),
          )
        : hint,
    );
  };

  const disclosure = (title: CopyKey, hint?: CopyKey): unknown =>
    h(
      'summary',
      { className: css.disclosure, 'data-chevron': IconChevronDownOutlineRegular ? '' : undefined },
      h(
        'span',
        { className: css.disclosureText },
        h('span', { className: css.label }, t(title)),
        hint ? h('span', { className: css.hint }, t(hint)) : null,
      ),
      IconChevronDownOutlineRegular ? h(IconChevronDownOutlineRegular, { size: 16 }) : null,
    );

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
    { className: css.section, 'aria-labelledby': `${id}-extraction` },
    h('h4', { className: css.heading, id: `${id}-extraction` }, t('extraction')),
    h(
      'div',
      { className: css.toggle },
      h(
        'div',
        null,
        h('span', { className: css.label }, t('extractEnabled')),
        extractHint
          ? h('p', { className: css.hint, id: `${id}-extract-hint` }, t(extractHint))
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
          { className: css.currentRule },
          h(
            'p',
            { className: css.hint },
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
            { className: css.includeTools },
            h(
              'label',
              null,
              h('input', {
                className: css.checkbox,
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
              { className: css.hint, id: `${id}-tools-hint` },
              t(Array.isArray(envTypes) ? 'extractTypesEnvironment' : 'toolExtractionHint'),
            ),
          )
        : null,
  );

  const savedRecall = recallChoice(value);
  const recall = (draft.recallChoice ?? savedRecall) as RecallChoice;
  const recallSection = h(
    'section',
    { className: css.section, 'aria-labelledby': `${id}-recall` },
    h('h4', { className: css.heading, id: `${id}-recall` }, t('recall')),
    h(
      'div',
      { className: css.field },
      h(
        'label',
        { htmlFor: `${id}-recall-choice`, className: css.label },
        t('recallMode'),
      ),
      select(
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
      h('p', { className: css.hint, id: `${id}-recall-hint` }, t(recallHints[recall])),
    ),
  );

  const group = (name: 'connection' | 'authentication', fields: readonly FieldSpec[]): unknown =>
    h(
      'section',
      { className: css.section, 'data-section': name, 'aria-labelledby': `${id}-${name}` },
      h('h4', { className: css.heading, id: `${id}-${name}` }, t(name)),
      h(
        'div',
        { className: fields.length > 1 ? css.pair : css.singleField },
        ...fields.map((field) =>
          renderField(name === 'authentication' && iam ? { ...field, hint: 'iamHint' } : field),
        ),
      ),
    );

  // The feedback line: one sanitized localized sentence. A `cleanupFailed`
  // failure carries the host-verified probe id (already format-checked), which
  // support can look up without exposing any server-side detail.
  const feedbackText = saving
    ? t(validated ? 'checkingAndSaving' : 'saving')
    : failure
      ? failure.error === 'cleanupFailed' && failure.probeId
        ? `${t('cleanupFailed')} ${failure.probeId}`
        : t(failure.error)
      : feedback
        ? t(feedback)
        : '';
  const errorState = Boolean(failure) || (feedback !== undefined && feedback !== 'saved');
  return h(
    'form',
    { className: css.settings, 'data-agentarts-memory-settings': '', onSubmit: save },
    stylesheet,
    !state.writable ? h('p', { className: css.notice, role: 'status' }, t('readOnly')) : null,
    desktop
      ? h(
          'section',
          { className: css.section, 'aria-labelledby': `${id}-storage-title` },
          h('h4', { className: css.heading, id: `${id}-storage-title` }, t('storage')),
          h(
            'div',
            { className: css.singleField },
            h(
              'div',
              { className: css.field },
              h('label', { className: css.label, htmlFor: `${id}-storage` }, t('desktopStorage')),
              select(
                {
                  id: `${id}-storage`,
                  name: DESKTOP_STORAGE_FIELD,
                  'aria-describedby': desktop.restartRequired ? `${id}-storage-restart` : undefined,
                  disabled,
                  value: nextStorage,
                  onChange: (event: { currentTarget: { value: string } }) =>
                    edit(DESKTOP_STORAGE_FIELD, event.currentTarget.value),
                },
                h('option', { value: 'agentarts' }, t('cloudStorage')),
                h('option', { value: 'local' }, t('localStorage')),
              ),
            ),
          ),
          desktop.restartRequired
            ? h(
                'p',
                {
                  id: `${id}-storage-restart`,
                  className: css.notice,
                  'data-restart-pending': '',
                  role: 'status',
                },
                IconWarningOutlineRegular
                  ? h(IconWarningOutlineRegular, { size: 14 })
                  : h('span', { 'aria-hidden': true }, '!'),
                h('span', null, t(desktop.current === 'local' ? 'restartFromLocal' : 'restartFromCloud')),
              )
            : null,
        )
      : null,
    !storedAt(value, 'spaceId') || !storedAt(value, 'endpoint')
      ? h('p', { className: css.notice }, t('setup'))
      : null,
    !desktop && restartPending
      ? h('p', { className: css.notice, role: 'status', 'data-restart-pending': '' }, t('restartPending'))
      : null,
    ops.length > 0 && !restartPending
      ? h('p', { className: css.hint, role: 'status' },
          t(savedHintKey()))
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
      { className: css.advanced },
      disclosure('advanced', 'advancedHint'),
      h(
        'div',
        { className: css.policyGroups },
        extraction,
        recallSection,
        h(
          'details',
          { className: css.credentials },
          disclosure('credentials'),
          h(
            'div',
            { className: css.advancedGrid },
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
      { className: css.actions },
      h(
        Button,
        {
          type: 'submit',
          variant: 'primary',
          size: 'md',
          disabled: disabled || ops.length === 0,
          'aria-busy': saving || undefined,
        },
        t('save'),
      ),
      h(
        'p',
        {
          id: `${id}-feedback`,
          className: css.feedback,
          role: 'status',
          'data-error': errorState ? '' : undefined,
        },
        feedbackText,
      ),
    ),
  );
}

interface ClientSessions {
  refresh?: () => Promise<void>;
}

interface ClientRemote {
  $on?: (event: string, listener: (...args: any[]) => void) => () => void;
}

export const inject = ['slots', 'configForms', 'locale', 'sessions', 'remote'];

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
  // The bundle slot provides the view, while both contributions use the same live form.
  const form = ctx.configForms.get(ROW_ID);

  ctx.effect(() => {
    const desktop = config?.desktopStorageStatus?.get() !== undefined || 'dshDesktop' in globalThis;
    // The loop reloads the session list once the form's authentication
    // generation moves — always after any in-flight pull settles, so the
    // reload cannot merge into one that predates the new credentials.
    const loop = createSessionRefreshLoop({ sessions: ctx.sessions ?? {} });
    let generation = generationOf(form.getSnapshot()) ?? 0;
    const unsubscribe = form.subscribe(() => {
      const next = generationOf(form.getSnapshot());
      if (next === undefined || next === generation) return;
      generation = next;
      loop.requestForGeneration();
    });

    // Installation can hand off persistence on Web. A settings save never
    // remounts persistence. Only installation needs a bounded readiness watch.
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
    const off = desktop ? undefined : ctx.remote?.$on?.('plugin-manager/changed', install);
    let disposed = false;
    return () => {
      disposed = true;
      clearTimeout(timer);
      unsubscribe();
      loop.dispose();
      off?.();
    };
  });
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
