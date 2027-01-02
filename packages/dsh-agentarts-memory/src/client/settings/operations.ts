/** Draft-to-mutation computation and save planning for the settings form. */
import { resolveConfig, type RawMemoryConfig } from '../../shared/memory-config.js';
import { DIALOGUE_EXTRACT_TYPES } from '../../shared/message-parts.js';
import {
  DESKTOP_STORAGE_FIELD,
  SETTING_POLICIES,
  needsValidation,
  type DesktopStorage,
  type DesktopStorageStatus,
} from '../../shared/connection-check.js';
import type { CopyKey } from '../locales.js';
import { FIELDS } from './schema.js';

export type DraftValue = string | boolean | readonly string[];

export type SettingsPathOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] };

export type RecallChoice = 'auto' | 'tool' | 'off' | 'toolsOnly';

export function storedAt(value: Record<string, unknown> | undefined, key: string): unknown {
  let node: unknown = value;
  for (const part of key.split('.')) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

export function recallChoice(value: Record<string, unknown> | undefined): RecallChoice {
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

// A save's effect category: the topmost policy among the changed paths and
// the storage target decides the hint, so the form never claims more effect
// than the save actually has.
function savedHintKey(paths: readonly string[], targetLocal: boolean): CopyKey {
  const saveApplies = (apply: string): boolean =>
    paths.some(path =>
      SETTING_POLICIES[path as keyof typeof SETTING_POLICIES]?.apply === apply);
  if (saveApplies('restart')) return 'restartSavedHint';
  if (targetLocal) return 'localSavedHint';
  if (saveApplies('validated-live')) return 'validateHint';
  return 'liveHint';
}

export interface SavePlan {
  readonly desktop: DesktopStorageStatus | undefined;
  readonly nextStorage: DesktopStorage;
  readonly ops: SettingsPathOp[];
  readonly validated: boolean;
  readonly restartPending: boolean;
  readonly hintKey: CopyKey;
}

/** Resolve the operations, validation target and effect hint of a draft. */
export function planSave(
  draft: Record<string, DraftValue>,
  stored?: Record<string, unknown>,
): SavePlan {
  const desktop = storedAt(stored, 'desktopStorageStatus') as DesktopStorageStatus | undefined;
  const storedStorage = storedAt(stored, DESKTOP_STORAGE_FIELD);
  const nextStorage: DesktopStorage =
    desktop && (draft[DESKTOP_STORAGE_FIELD] ?? storedStorage) === 'local' ? 'local' : 'agentarts';
  const ops = buildOps(draft, stored);
  const choosingStorage = Object.hasOwn(draft, DESKTOP_STORAGE_FIELD) &&
    nextStorage !== (storedStorage ?? 'agentarts');
  const activating = desktop?.current === 'local' && storedStorage === undefined &&
    needsValidation(ops.map(op => op.path.join('.')), nextStorage);
  if (desktop && (choosingStorage || activating)) {
    ops.push({ op: 'set', path: [DESKTOP_STORAGE_FIELD], value: nextStorage });
  }
  const paths = ops.map(op => op.path.join('.'));
  const validated = needsValidation(paths, nextStorage);
  const restartPending = desktop?.restartRequired ?? storedAt(stored, 'restartRequired') === true;
  const hintKey = savedHintKey(paths, nextStorage === 'local');
  return { desktop, nextStorage, ops, validated, restartPending, hintKey };
}
