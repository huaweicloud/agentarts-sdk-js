/** Settings form view rendered in the bundle and component-row slots. */
import { DESKTOP_STORAGE_FIELD } from '../../shared/connection-check.js';
import { DIALOGUE_EXTRACT_TYPES, EXTRACT_EVENT_TYPES } from '../../shared/message-parts.js';
import type { CopyKey, Translate } from '../locales.js';
import type { ConfigForm } from './contract.js';
import {
  planSave,
  recallChoice,
  storedAt,
  type DraftValue,
  type RecallChoice,
} from './operations.js';
import { FIELDS, type FieldSpec } from './schema.js';
import {
  checkConnection,
  checkPayload,
  invalidFieldFor,
  type CheckFailure,
} from './validation.js';
import css from '../AgentArtsSettings.module.css';

const PROJECT_URL = 'https://github.com/huaweicloud/agentarts-sdk-js';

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

type FormProps = ConfigForm & { hasSavedKey(): boolean };
type SettingsProps = FormProps & { view: 'summary' | 'page'; t: Translate };

export function MemoryRowConfig(props: SettingsProps): unknown {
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

  if (state.status !== 'ready') {
    return h(
      'div',
      { className: css.settings, 'data-agentarts-memory-settings': '' },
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

  const { desktop, nextStorage, ops, validated, restartPending, hintKey } = planSave(draft, value);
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

  const invalidField = invalidFieldFor(failure, iam);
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
    let hint: unknown = null;
    if (hintKey === 'providerHint') {
      const [beforeLink, afterLink] = t(hintKey).split('{link}');
      hint = h(
        'p',
        { id: hintId, className: css.hint },
        beforeLink,
        h(
          'a',
          { className: css.hintLink, href: PROJECT_URL, target: '_blank', rel: 'noopener noreferrer' },
          t('providerReference'),
        ),
        afterLink,
      );
    } else if (hintKey) {
      hint = h('p', { id: hintId, className: css.hint }, t(hintKey));
    }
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

  const toggle = (
    label: CopyKey,
    hint: CopyKey | undefined,
    hintId: string,
    checked: boolean,
    locked: boolean,
    onChange: (checked: boolean) => void,
  ): unknown =>
    h(
      'label',
      { className: css.toggle },
      h(
        'span',
        { className: css.toggleCopy },
        h('span', { className: css.label }, t(label)),
        hint ? h('span', { className: css.hint, id: hintId }, t(hint)) : null,
      ),
      h(Switch, {
        label: t(label),
        describedBy: hint ? hintId : undefined,
        checked,
        disabled: disabled || locked,
        onChange,
      }),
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
    toggle(
      'extractEnabled',
      extractHint,
      `${id}-extract-hint`,
      extracting,
      typeof envEnabled === 'boolean',
      (checked) => edit('extract.enabled', checked),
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
        ? toggle(
            'includeToolExtraction',
            Array.isArray(envTypes) ? 'extractTypesEnvironment' : 'toolExtractionHint',
            `${id}-tools-hint`,
            includeTools,
            Array.isArray(envTypes),
            (checked) => edit('extract.types', checked ? EXTRACT_EVENT_TYPES : DIALOGUE_EXTRACT_TYPES),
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
  const storageHintId = nextStorage === 'agentarts' ? `${id}-storage-hint` : undefined;
  return h(
    'form',
    { className: css.settings, 'data-agentarts-memory-settings': '', onSubmit: save },
    !state.writable ? h('p', { className: css.notice, role: 'status' }, t('readOnly')) : null,
    desktop
      ? h(
          'div',
          { className: css.storage },
          h(
            'div',
            { className: css.field },
            h('label', { className: css.label, htmlFor: `${id}-storage` }, t('desktopStorage')),
            select(
              {
                id: `${id}-storage`,
                name: DESKTOP_STORAGE_FIELD,
                'aria-describedby': desktop.restartRequired
                  ? `${id}-storage-restart`
                  : storageHintId,
                disabled,
                value: nextStorage,
                onChange: (event: { currentTarget: { value: string } }) =>
                  edit(DESKTOP_STORAGE_FIELD, event.currentTarget.value),
              },
              h('option', { value: 'agentarts' }, t('cloudStorage')),
              h('option', { value: 'local' }, t('localStorage')),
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
    storageHintId
      ? h('p', { id: storageHintId, className: css.hint }, t('cloudStorageHint'))
      : null,
    !storedAt(value, 'spaceId') || !storedAt(value, 'endpoint')
      ? h('p', { className: css.notice }, t('setup'))
      : null,
    !desktop && restartPending
      ? h('p', { className: css.notice, role: 'status', 'data-restart-pending': '' }, t('restartPending'))
      : null,
    ops.length > 0 && !restartPending
      ? h('p', { className: css.hint, role: 'status' },
          t(hintKey))
      : null,
    ...FIELDS.filter((field) => field.group === 'connection').map(renderField),
    h(
      'div',
      { className: css.columns, role: 'group', 'aria-label': t('authentication') },
      ...FIELDS.filter(
        (field) => field.group === 'authentication' && (!iam || field.key === 'authType'),
      ).map((field) => renderField(iam ? { ...field, hint: 'iamHint' } : field)),
    ),
    h(
      'details',
      { className: css.advanced, open: true },
      disclosure('advanced', 'advancedHint'),
      h(
        'div',
        { className: css.policyGroups },
        extraction,
        recallSection,
        h(
          'details',
          { className: css.identity, open: true },
          disclosure('sessionIdentity'),
          h(
            'div',
            { className: css.columns },
            ...FIELDS.filter(
              (field) => field.group === 'identity' && (!provider || field.key !== 'actorId'),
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
