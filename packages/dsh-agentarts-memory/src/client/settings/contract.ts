/** Host settings-form contract exposed to the client plugin. */
import type { SettingsPathOp } from './operations.js';

export interface ConfigSnapshot {
  status: 'loading' | 'ready' | 'unavailable';
  value: Record<string, unknown> | undefined;
  revision: number | undefined;
  writable: boolean;
}

export interface ConfigForm {
  getSnapshot(): ConfigSnapshot;
  subscribe(listener: () => void): () => void;
  mutate(ops: readonly SettingsPathOp[], revision?: number): Promise<boolean>;
}

export interface SettingsMirror {
  getSnapshot(): {
    view?: {
      namespaces: readonly {
        ns: string;
        secrets?: readonly { path: readonly string[]; set: boolean }[];
      }[];
    };
  };
}
