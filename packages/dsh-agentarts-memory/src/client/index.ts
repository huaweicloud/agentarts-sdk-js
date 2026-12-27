/** Shared settings panel for the bundle and its component row. */
/** The plugin's module name, as the bundle patch declares it. */
const PACKAGE_NAME = '@huaweicloud/dsh-agentarts-memory';

/** The installed row id is also the Host settings namespace. */
export const ROW_ID = 'dsh-agentarts-memory';

/** The slot cell key: `<package name>#<row id>` (ui-plugin-manager contract). */
export const ROW_CONFIG_KEY = `${PACKAGE_NAME}#${ROW_ID}`;

/** The `plugins.bundle.config` cell key: the bundle's package name. */
export const BUNDLE_CONFIG_KEY = PACKAGE_NAME;

const LOCALE = 'agentarts.memory.settings';

const en = {
  connection: 'Memory space',
  spaceId: 'Space ID',
  spaceIdHint:
    'Copy from the AgentArts console. This selects where sessions and memories are stored.',
  endpoint: 'Endpoint',
  endpointHint: 'Use the data-plane address for your memory space’s region.',
  authentication: 'Authentication',
  authType: 'Method',
  apiKeyMethod: 'API key',
  iamMethod: 'IAM',
  iamHint: 'Uses the cloud runtime identity. The endpoint must use HTTPS.',
  apiKey: 'API key',
  apiKeyHint: 'Alternatively, set a credential reference in Advanced settings.',
  apiKeySaved: 'Saved · enter a new key to replace it',
  apiKeyRemoved: 'The stored key will be removed when you save.',
  removeKey: 'Remove key',
  advanced: 'Advanced settings',
  advancedHint: 'Credential reference and session identity',
  apiKeyEnv: 'Credential reference',
  apiKeyEnvHint:
    'Name of a DSH credential or environment variable. An API key entered above takes precedence.',
  identityMode: 'User identity',
  staticIdentity: 'Fixed user ID',
  providerIdentity: 'From the host per session',
  providerHint: 'Requires the host’s memoryIdentity service.',
  actorId: 'User ID',
  actorIdHint: 'Defaults to dsh-user. This ID scopes stored sessions and memories.',
  assistantId: 'Assistant ID',
  assistantIdHint: 'Defaults to dsh. Use the same ID to read back what you write.',
  setup: 'Enter your memory space details and configure authentication before saving.',
  loading: 'Loading settings…',
  unavailable: 'Settings are unavailable. Check that the plugin is enabled.',
  readOnly: 'This profile’s settings are read-only.',
  save: 'Save settings',
  saving: 'Saving…',
  saved: 'Saved. Changes apply to subsequent requests.',
  refused: 'Settings could not be saved. Review the values and try again.',
  failed: 'Unable to reach DSH. Try saving again.',
  unconfigured: 'Setup required',
} as const;

type CopyKey = keyof typeof en;
type Translate = (key: CopyKey) => string;

const zh: Record<CopyKey, string> = {
  connection: '记忆库连接',
  spaceId: '记忆库 ID',
  spaceIdHint: '在 AgentArts 控制台复制 Space ID。切换后，后续读写进入新库。',
  endpoint: '接入地址',
  endpointHint: '填写记忆库所在区域的数据面地址。',
  authentication: '认证',
  authType: '认证方式',
  apiKeyMethod: 'API 密钥',
  iamMethod: 'IAM（云身份）',
  iamHint: '使用云运行环境的身份。接入地址须使用 HTTPS。',
  apiKey: 'API 密钥',
  apiKeyHint: '也可以在高级设置中填写凭证引用。',
  apiKeySaved: '已保存，输入新密钥可替换',
  apiKeyRemoved: '保存后将移除已存储的密钥。',
  removeKey: '移除密钥',
  advanced: '高级设置',
  advancedHint: '凭证引用与会话身份',
  apiKeyEnv: '凭证引用',
  apiKeyEnvHint: '填写 DSH 凭证名称或环境变量名。上方直接填写的 API 密钥优先生效。',
  identityMode: '用户身份',
  staticIdentity: '固定用户 ID',
  providerIdentity: '由宿主按会话提供',
  providerHint: '需要宿主提供 memoryIdentity 服务。',
  actorId: '用户 ID',
  actorIdHint: '默认为 dsh-user。会话与记忆按此 ID 隔离。',
  assistantId: '助手 ID',
  assistantIdHint: '默认为 dsh。读取会话时使用与写入一致的 ID。',
  setup: '填写记忆库信息，配置认证后保存。',
  loading: '正在读取设置…',
  unavailable: '设置暂不可用。请确认插件已启用。',
  readOnly: '当前配置为只读。',
  save: '保存设置',
  saving: '正在保存…',
  saved: '已保存，后续请求将使用新设置。',
  refused: '无法保存。请检查填写的值后重试。',
  failed: '无法连接 DSH，请重试。',
  unconfigured: '待配置',
};

export interface FieldSpec {
  readonly key: string;
  readonly group: 'connection' | 'authentication' | 'advanced';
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
    group: 'advanced',
    label: 'apiKeyEnv',
    hint: 'apiKeyEnvHint',
    placeholder: 'HUAWEICLOUD_SDK_MEMORY_API_KEY',
  },
  {
    key: 'identity.mode',
    group: 'advanced',
    label: 'identityMode',
    options: { static: 'staticIdentity', provider: 'providerIdentity' },
  },
  {
    key: 'actorId',
    group: 'advanced',
    label: 'actorId',
    hint: 'actorIdHint',
    placeholder: 'dsh-user',
  },
  {
    key: 'assistantId',
    group: 'advanced',
    label: 'assistantId',
    hint: 'assistantIdHint',
    placeholder: 'dsh',
  },
];

/** One ordered field operation of an atomic section mutation. */
export interface SettingsPathOp {
  readonly op: 'set';
  readonly path: readonly string[];
  readonly value: unknown;
}

/**
 * The mutation for one save: every user-touched draft field is set (a field
 * cleared back to empty is set to '', which the schema treats as unset), so
 * one save is always the full intended section.
 *
 * @param draft - the edited values (only user-touched keys present)
 * @returns ordered set-operations for `form.mutate`
 */
export function buildOps(draft: Record<string, string>): SettingsPathOp[] {
  return FIELDS.filter((field) => Object.prototype.hasOwnProperty.call(draft, field.key)).map(
    (field) => ({
      op: 'set' as const,
      path: field.key.split('.'),
      value: draft[field.key] ?? '',
    }),
  );
}

/** Read one stored value out of the settings section by dotted path. */
function storedAt(value: Record<string, unknown> | undefined, key: string): string {
  let node: unknown = value;
  for (const part of key.split('.')) {
    if (node === null || typeof node !== 'object') return '';
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' ? node : '';
}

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

type SettingsProps = ConfigForm & { view: 'summary' | 'page'; t: Translate };

function MemoryRowConfig(props: SettingsProps): unknown {
  const react = require('react') as ReactSurface;
  const { Button } = require('@deepseek-ai/dsh-client-ui-primitives/client') as { Button: unknown };
  const { t } = props;
  const h = react.createElement;
  const id = react.useId();
  const [draft, setDraft] = react.useState<Record<string, string>>({});
  const [saving, setSaving] = react.useState(false);
  const [feedback, setFeedback] = react.useState<'saved' | 'refused' | 'failed' | undefined>(
    undefined,
  );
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
  const current = (key: string): string => draft[key] ?? storedAt(value, key);
  const edit = (key: string, next: string): void => {
    setDraft((previous) => ({ ...previous, [key]: next }));
    setFeedback(undefined);
  };
  const iam = current('authType') === 'IAM';
  const provider = current('identity.mode') === 'provider';
  const keyStored = storedAt(value, 'apiKey') !== '';
  const keyStagedForRemoval = keyStored && draft.apiKey === '';

  const save = (event: { preventDefault(): void }): void => {
    event.preventDefault();
    const ops = buildOps(draft);
    if (ops.length === 0 || disabled) return;
    setSaving(true);
    setFeedback(undefined);
    void props
      .mutate(ops, state.revision)
      .then((accepted) => {
        setFeedback(accepted ? 'saved' : 'refused');
        if (accepted) setDraft({});
      })
      .catch(() => {
        setFeedback('failed');
      })
      .finally(() => {
        setSaving(false);
      });
  };

  const field = (spec: FieldSpec): unknown => {
    const fieldId = `${id}-${spec.key}`;
    const hintId = `${fieldId}-hint`;
    const isKey = spec.key === 'apiKey';
    const hintKey =
      isKey && keyStagedForRemoval
        ? 'apiKeyRemoved'
        : spec.key === 'identity.mode' && provider
          ? 'providerHint'
          : spec.hint;
    const props = {
      id: fieldId,
      name: spec.key,
      value: isKey ? (draft.apiKey ?? '') : current(spec.key),
      disabled,
      'aria-describedby': hintKey && hintId,
      onChange: (event: { currentTarget: { value: string } }): void =>
        edit(spec.key, event.currentTarget.value),
    };
    const control = spec.options
      ? h(
          'select',
          props,
          ...Object.entries(spec.options).map(([value, label]) =>
            h('option', { key: value, value }, t(label)),
          ),
        )
      : h('input', {
          ...props,
          type: isKey ? 'password' : 'text',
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
        h('label', { htmlFor: fieldId }, t(spec.label)),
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
      control,
      hintKey ? h('p', { id: hintId, className: 'memory-hint' }, t(hintKey)) : null,
    );
  };

  const group = (name: 'connection' | 'authentication', fields: readonly FieldSpec[]): unknown =>
    h(
      'section',
      { className: 'memory-section', 'data-section': name, 'aria-labelledby': `${id}-${name}` },
      h('h4', { id: `${id}-${name}` }, t(name)),
      h(
        'div',
        { className: 'memory-pair' },
        ...fields.map(field),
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
        { className: 'memory-advanced-grid' },
        ...FIELDS.filter((f) => f.group === 'advanced' && (!iam || f.key !== 'apiKeyEnv')).map(
          field,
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
          disabled: disabled || Object.keys(draft).length === 0,
        },
        t(saving ? 'saving' : 'save'),
      ),
      h(
        'p',
        {
          className: 'memory-hint',
          role: 'status',
          'data-error': feedback === 'failed' || feedback === 'refused' ? '' : undefined,
        },
        feedback ? t(feedback) : '',
      ),
    ),
  );
}

export const inject = ['slots', 'configForms', 'locale'];

export function apply(ctx: {
  slots: {
    inject: (name: string, register: () => unknown) => unknown;
    register: (
      options: { name: string; key: string; locale: string; inject: () => ConfigForm },
      component: typeof MemoryRowConfig,
    ) => unknown;
  };
  configForms: { get: (namespace: string) => ConfigForm };
  locale: {
    register: (
      namespace: string,
      dictionaries: Record<string, Record<CopyKey, string>>,
    ) => () => void;
  };
  effect: (install: () => () => void) => unknown;
}): void {
  ctx.effect(() => ctx.locale.register(LOCALE, { en, zh }));
  // The bundle slot provides the view, while both contributions use the same live form.
  const form = ctx.configForms.get(ROW_ID);
  const settings = {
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
