/** Field schema for the AgentArts Memory Space settings form. */
import type { CopyKey } from '../locales.js';

export interface FieldSpec {
  readonly key: string;
  readonly group: 'connection' | 'authentication' | 'identity';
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
    group: 'authentication',
    label: 'apiKeyEnv',
    hint: 'apiKeyEnvHint',
    placeholder: 'HUAWEICLOUD_SDK_MEMORY_API_KEY',
  },
  {
    key: 'identity.mode',
    group: 'identity',
    label: 'identityMode',
    options: { static: 'staticIdentity', provider: 'providerIdentity' },
  },
  {
    key: 'actorId',
    group: 'identity',
    label: 'actorId',
    hint: 'actorIdHint',
    placeholder: 'dsh-user',
  },
  {
    key: 'assistantId',
    group: 'identity',
    label: 'assistantId',
    hint: 'assistantIdHint',
    placeholder: 'dsh',
  },
];
