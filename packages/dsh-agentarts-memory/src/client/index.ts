/**
 * Client half of the plugin: the Desktop configuration page.
 *
 * Registers the same configuration component under two ui-plugin-manager
 * slots: `plugins.bundle.config` (keyed by the package name — the page the
 * bundle's 设置 tab renders between the header and the rows) and
 * `plugins.row.config` (keyed `<package>#<row id>` — the configure control
 * the bundle's row gains). The page owns the form (Host-resolved section
 * values plus one atomic mutate). Every field is editable here and every
 * save is hot: the host commits volatile values into the running fiber's
 * references and the plugin re-reads them per operation, so the next request
 * already uses the new configuration — including the very first one after
 * install (an unconfigured plugin wires itself within a second of the save).
 * This module is compiled by the package build and wrapped into the
 * `window.__ModuleLoader__.load` registration (see scripts/build-client.mjs),
 * so it must stay free of import/export syntax and of top-level side effects
 * — the only `require` word used is the module table's `react`, resolved
 * inside functions so importing this file in Node tests stays safe.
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
  /** Dotted config path (`identity.mode` addresses the nested field). */
  readonly key: string;
  readonly label: string;
  readonly hint: string;
  readonly type?: 'text' | 'password' | 'select';
  readonly options?: readonly string[];
}

/**
 * Every editable field of the plugin's configuration. All saves are hot: the
 * host commits the volatile values into the running fiber's references and
 * the plugin reads them per operation, so the next request already uses the
 * new values. An unconfigured plugin wires itself within a second of the
 * first save, so installation needs nothing but this form.
 */
export const FIELDS: readonly FieldSpec[] = [
  {
    key: 'spaceId',
    label: 'Space ID',
    hint: 'AgentArts 记忆库 Space ID（控制台获取）。数据范围键：切换后，后续读写进入新 Space；旧 Space 的会话与记忆保留，切回即恢复。',
  },
  {
    key: 'endpoint',
    label: '接入点',
    hint: '数据面地址，例如 https://memory.cn-southwest-2.huaweicloud-agentarts.com',
  },
  {
    key: 'authType',
    label: '认证方式',
    hint: 'API_KEY：使用 API 密钥；IAM：使用云服务身份（要求 HTTPS 接入点）',
    type: 'select',
    options: ['API_KEY', 'IAM'],
  },
  {
    key: 'identity.mode',
    label: '身份模式',
    hint: 'static：所有会话使用下方配置的用户 ID；provider：按 DSH 会话 ID 从 memoryIdentity 服务解析（需宿主提供）',
    type: 'select',
    options: ['static', 'provider'],
  },
  {
    key: 'actorId',
    label: '用户 ID',
    hint: '静态身份的用户 ID（默认 dsh-user，环境变量 AGENTARTS_MEMORY_USER_ID 优先）。记忆按用户隔离：切换即切换可见范围。',
  },
  {
    key: 'assistantId',
    label: '助手 ID',
    hint: '写入会话与消息时使用的平台助手 ID（默认 dsh）；读取与写入保持一致即可。',
  },
  {
    key: 'apiKey',
    label: 'API Key',
    hint: '字面量密钥（优先于凭证引用）。推荐改用凭证引用，避免密钥写入配置文件。',
    type: 'password',
  },
  {
    key: 'apiKeyEnv',
    label: '凭证引用',
    hint: '按请求解析的凭证引用名，默认 AGENTARTS_MEMORY_API_KEY；通过 DSH 凭证服务或启动环境提供值。',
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

/** The one-liner the plugins list shows for this row's configuration. */
export function summaryLine(value: Record<string, unknown> | undefined): string {
  if (value === undefined) return '';
  const space = storedAt(value, 'spaceId');
  const hasKey = typeof value.apiKey === 'string' && value.apiKey !== '';
  const hasRef = typeof value.apiKeyEnv === 'string' && value.apiKeyEnv !== '';
  if (space === '' || storedAt(value, 'endpoint') === '')
    return '未配置：请在设置页填写 Space ID 与接入点';
  const key = hasKey ? 'API 密钥已配置' : hasRef ? `凭证引用 ${String(value.apiKeyEnv)}` : '密钥未配置';
  return `Space ${space} · ${key}`;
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
    // The settings namespace is not exposed (plugin not activated, or it is
    // re-activating right now): say what to do instead of an empty page.
    return h(
      'div',
      { style: pendingStyle },
      '配置暂不可用：插件未激活或正在重启。请确认插件行已启用；若刚更新过插件，稍候片刻表单会自动恢复。',
    );
  }

  const current = (key: string): string => {
    const edited = draft[key];
    if (edited !== undefined) return edited;
    return storedAt(value, key);
  };
  const edit = (key: string, next: string): void => {
    setDraft({ ...draft, [key]: next });
  };

  const pending =
    current('spaceId') === '' ||
    current('endpoint') === '' ||
    (current('apiKey') === '' && current('apiKeyEnv') === '');

  const save = (): void => {
    const ops = buildOps(draft);
    if (ops.length === 0 || saving) return;
    setSaving(true);
    void props
      .form!.mutate(ops, state?.revision)
      .then((accepted) => {
        setMessage(
          accepted
            ? '已保存，立即生效：下一请求即用新配置。'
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

  return h(
    'div',
    null,
    pending
      ? h(
          'div',
          { style: pendingStyle },
          '插件尚未完成配置：填写 Space ID、接入点和密钥后保存，插件约一秒内自动开始工作，无需重启。',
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
const actionsStyle = { display: 'flex', gap: 12, alignItems: 'center' } as const;
const messageStyle = { fontSize: 13 } as const;

/**
 * Services this client entry needs from the client tree: the slot registry
 * the ui-plugin-manager configuration cells ride on. Without declaring it the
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
