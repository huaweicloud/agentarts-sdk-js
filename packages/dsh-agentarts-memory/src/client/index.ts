/**
 * Client half of the plugin: the Desktop configuration page.
 *
 * Registers the same configuration component under two ui-plugin-manager
 * slots: `plugins.bundle.config` (keyed by the package name — the page the
 * bundle's 设置 tab renders between the header and the rows) and
 * `plugins.row.config` (keyed `<package>#<row id>` — the configure control
 * the bundle's row gains). The page owns the form (Host-resolved section
 * values plus one atomic mutate). This module is compiled by the package
 * build and wrapped into the `window.__ModuleLoader__.load` registration
 * (see scripts/build-client.mjs), so it must stay free of import/export
 * syntax and of top-level side effects — the only `require` word used is the
 * module table's `react`, resolved inside functions so importing this file
 * in Node tests stays safe.
 *
 * @module dsh-agentarts-memory/client
 */

/** The plugin's module name, as the bundle patch declares it. */
const PACKAGE_NAME = '@huaweicloud/dsh-agentarts-memory';

/** The row id of this plugin inside its bundle patch. */
export const ROW_ID = 'dsh-agentarts-memory';

/** The slot cell key: `<package name>#<row id>` (ui-plugin-manager contract). */
export const ROW_CONFIG_KEY = `${PACKAGE_NAME}#${ROW_ID}`;

/** The `plugins.bundle.config` cell key: the bundle's package name. */
export const BUNDLE_CONFIG_KEY = PACKAGE_NAME;

/** One field the form edits. */
export interface FieldSpec {
  readonly key: string;
  readonly label: string;
  readonly hint: string;
  readonly type?: 'text' | 'password' | 'select';
  readonly options?: readonly string[];
}

/**
 * The live (volatile) fields the settings form edits. Saving commits them
 * into the running plugin without a restart — the API key reaches the next
 * request immediately.
 */
export const FIELDS: readonly FieldSpec[] = [
  {
    key: 'apiKey',
    label: 'API Key',
    hint: '字面量密钥（优先于凭证引用）。保存后立即生效，无需重启。推荐改用凭证引用，避免密钥写入配置文件。',
    type: 'password',
  },
  {
    key: 'apiKeyEnv',
    label: '凭证引用',
    hint: '按请求解析的凭证引用名，默认 AGENTARTS_MEMORY_API_KEY；通过 DSH 凭证服务或启动环境提供值。保存后立即生效。',
  },
];

/**
 * Deployment coordinates that deliberately stay restart-scoped: the DSH
 * settings write path refuses non-volatile fields, so they can only change
 * through the profile patch (cordis.patch.yml) plus a plugin restart.
 */
export const RESTART_FIELDS: readonly { key: string; label: string; hint: string }[] = [
  {
    key: 'spaceId',
    label: 'Space ID',
    hint: 'AgentArts 记忆库 Space ID。数据范围键：切换后旧 Space 的会话与记忆不再可见，切回即恢复。',
  },
  {
    key: 'endpoint',
    label: 'Endpoint',
    hint: '数据面 HTTPS 地址，例如 https://memory.cn-southwest-2.huaweicloud-agentarts.com',
  },
  { key: 'authType', label: '认证方式', hint: 'API_KEY 使用密钥；IAM 使用运行时元数据' },
  {
    key: 'actorId',
    label: '用户 ID',
    hint: '静态身份的用户 ID。记忆按用户隔离，切换即切换可见范围。',
  },
  { key: 'assistantId', label: '助手 ID', hint: '默认 dsh；读取已有记忆时与写入时保持一致' },
];

/** One ordered field operation of an atomic section mutation. */
export interface SettingsPathOp {
  readonly op: 'set';
  readonly path: readonly string[];
  readonly value: unknown;
}

/**
 * The mutation for one save: every non-empty draft field is set; a field the
 * user cleared back to empty is set to '' (the schema treats '' as unset for
 * these optional strings), so one save is always the full intended section.
 *
 * @param draft - the edited values (only user-touched keys present)
 * @returns ordered set-operations for `form.mutate`
 */
export function buildOps(draft: Record<string, string>): SettingsPathOp[] {
  return FIELDS.filter((field) => Object.prototype.hasOwnProperty.call(draft, field.key)).map(
    (field) => ({ op: 'set' as const, path: [field.key], value: draft[field.key] ?? '' }),
  );
}

/** The one-liner the plugins list shows for this row's configuration. */
export function summaryLine(value: Record<string, unknown> | undefined): string {
  // The settings projection carries only the volatile fields; the deployment
  // coordinates (spaceId/endpoint) are restart-scoped and not in it.
  if (value === undefined) return '';
  const hasKey = typeof value.apiKey === 'string' && value.apiKey !== '';
  const hasRef = typeof value.apiKeyEnv === 'string' && value.apiKeyEnv !== '';
  if (!hasKey && !hasRef) return '密钥未配置（待配置状态：会话等待持久化服务）';
  return hasKey ? 'API 密钥已配置' : `凭证引用 ${String(value.apiKeyEnv)}`;
}

/** Minimal React surface this module needs, through the module table only. */
interface ReactSurface {
  createElement(
    type: unknown,
    props: Record<string, unknown> | null,
    ...children: unknown[]
  ): unknown;
  useState<S>(initial: S): [S, (value: S) => void];
}

declare const require: (id: string) => unknown;

/** The form component the slot renders. */
function MemoryRowConfig(props: {
  view: 'summary' | 'page';
  form?: {
    state: {
      status: string;
      value: Record<string, unknown> | undefined;
      revision: number | undefined;
      writable: boolean;
    };
    mutate: (ops: readonly SettingsPathOp[], revision?: number) => Promise<boolean>;
  };
}): unknown {
  const react = require('react') as ReactSurface;
  const h = react.createElement;
  const [draft, setDraft] = react.useState<Record<string, string>>({});
  const [saving, setSaving] = react.useState(false);
  const [message, setMessage] = react.useState('');
  const state = props.form?.state;
  const value = state?.value;

  if (props.view === 'summary') {
    return h('span', null, summaryLine(value));
  }
  if (props.form === undefined) {
    // The settings namespace is not exposed (plugin not yet activated, or no
    // volatile fields reached the host): say what to do instead of an empty page.
    return h(
      'div',
      { style: pendingStyle },
      '配置暂不可用：插件尚未以带可编辑字段的配置激活。请先通过 profile 的 cordis.patch.yml 完成首次配置并重启（详见 README），之后密钥与凭证引用可在此表单中热更新。',
    );
  }

  const current = (key: string): string => {
    const edited = draft[key];
    if (edited !== undefined) return edited;
    const stored = value?.[key];
    return typeof stored === 'string' ? stored : '';
  };
  const edit = (key: string, next: string): void => {
    setDraft({ ...draft, [key]: next });
  };

  const pending = current('apiKey') === '' && current('apiKeyEnv') === '';

  const save = (): void => {
    const ops = buildOps(draft);
    if (ops.length === 0 || saving) return;
    setSaving(true);
    void props
      .form!.mutate(ops, state?.revision)
      .then((accepted) => {
        setMessage(
          accepted
            ? '已保存，新密钥立即对下一个请求生效。'
            : '保存被拒绝：配置未通过校验，请检查取值。',
        );
        if (accepted) setDraft({});
      })
      .catch(() => {
        setMessage('保存失败：无法连接宿主，请重试。');
      })
      .finally(() => {
        setSaving(false);
      });
  };

  const label = (field: FieldSpec, control: unknown): unknown =>
    h(
      'label',
      { style: labelStyle },
      control,
      ' ',
      field.label,
      h('div', { style: hintStyle }, field.hint),
    );

  const controls = FIELDS.map((field) => {
    const value2 = current(field.key);
    const common = {
      value: value2,
      onChange: (event: { target: { value: string } }): void => edit(field.key, event.target.value),
    };
    const control =
      field.type === 'select'
        ? h(
            'select',
            { ...common, style: inputStyle },
            ...((field.options ?? []).map((option) =>
              h('option', { value: option }, option),
            ) as unknown[]),
          )
        : h('input', {
            ...common,
            type: field.type === 'password' ? 'password' : 'text',
            style: inputStyle,
          });
    return h('div', { key: field.key, style: rowStyle }, label(field, control));
  });

  const restartInfo = h(
    'div',
    { style: restartStyle },
    h('div', { style: labelStyle }, '以下参数需通过配置文件修改（重启后生效）'),
    h(
      'div',
      { style: hintStyle },
      '编辑 $DSH_HOME/profiles/<profile>/cordis.patch.yml 中 dsh-agentarts-memory 条目的 config，重启 DSH。这些参数决定数据范围（会话与记忆的存放和可见范围），故不提供热更新。',
    ),
    ...RESTART_FIELDS.map((field) =>
      h(
        'div',
        { key: field.key, style: rowStyle },
        h('strong', null, field.label, '：'),
        ' ',
        field.hint,
      ),
    ),
  );

  return h(
    'div',
    null,
    pending
      ? h(
          'div',
          { style: pendingStyle },
          '尚无可用密钥：填写 API Key 或凭证引用后保存，插件即可开始工作。',
        )
      : null,
    ...controls,
    h(
      'div',
      { style: actionsStyle },
      h(
        'button',
        {
          type: 'button',
          disabled: saving || opsEmpty(draft) || state?.writable === false,
          onClick: save,
        },
        saving ? '保存中…' : '保存配置',
      ),
      message !== '' ? h('span', { style: messageStyle }, message) : null,
    ),
    restartInfo,
  );
}

function opsEmpty(draft: Record<string, string>): boolean {
  return buildOps(draft).length === 0;
}

const inputStyle = {
  display: 'block',
  width: '100%',
  maxWidth: '420px',
  margin: '4px 0 2px',
  padding: '4px 8px',
};
const rowStyle = { margin: '0 0 12px' };
const labelStyle = { display: 'block', fontWeight: 600 } as const;
const hintStyle = { fontWeight: 400, fontSize: 12, opacity: 0.75, margin: '2px 0 0' } as const;
const pendingStyle = {
  border: '1px solid currentColor',
  borderRadius: 8,
  padding: '8px 12px',
  margin: '0 0 12px',
} as const;
const restartStyle = {
  borderTop: '1px solid rgba(128,128,128,0.35)',
  paddingTop: 12,
  marginTop: 16,
} as const;
const actionsStyle = { display: 'flex', gap: 12, alignItems: 'center' } as const;
const messageStyle = { fontSize: 13 } as const;

/**
 * Services this client entry needs from the client tree. `slots` is what the
 * ui-plugin-manager slot registry rides on — without declaring it here the
 * Loader activates the entry without the service and every registration
 * below throws, leaving the 设置 tab blank.
 */
export const inject = ['slots'];

/** The client plugin entry: register the bundle and row configuration pages. */
export function apply(ctx: {
  slots: {
    inject: (name: string, register: () => unknown) => unknown;
    register: (options: { name: string; key: string }, component: unknown) => unknown;
  };
}): void {
  ctx.slots.inject('plugins.bundle.config', () =>
    ctx.slots.register({ name: 'plugins.bundle.config', key: BUNDLE_CONFIG_KEY }, MemoryRowConfig),
  );
  ctx.slots.inject('plugins.row.config', () =>
    ctx.slots.register({ name: 'plugins.row.config', key: ROW_CONFIG_KEY }, MemoryRowConfig),
  );
}
