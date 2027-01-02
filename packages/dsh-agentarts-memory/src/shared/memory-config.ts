/** How recall participates in a turn. */
export type RecallMode = 'auto' | 'tool' | 'off';

/** Numeric settings shared by the runtime resolver and the settings form. */
export const MEMORY_LIMITS = {
  searchTimeoutMs: { fallback: 5000, min: 100, max: 120000 },
  recallTimeoutMs: { fallback: 1000, min: 100, max: 120000 },
  topK: { fallback: 5, min: 1, max: 50 },
  minScore: { fallback: 0.35, min: 0, max: 1 },
  tokenBudget: { fallback: 600, min: 120, max: 8000 },
  cacheMs: { fallback: 60000, min: 0, max: 3600000 },
  minQueryChars: { fallback: 8, min: 0, max: 2000 },
  preferenceTokenBudget: { fallback: 150, min: 0, max: 8000 },
} as const;

/** Resolved recall limits and mode. */
export interface RecallConfig {
  mode: RecallMode;
  timeoutMs: number;
  topK: number;
  minScore: number;
  tokenBudget: number;
  cacheMs: number;
  minQueryChars: number;
  /** Tokens reserved for standing preferences (RFC 0005); 0 disables the load. */
  preferenceTokenBudget: number;
}

/** Tools switch. */
export interface ToolsConfig {
  enabled: boolean;
}

/** Only the plugin root can supply deployment coordinates and platform identity. */
export interface DeploymentConfig {
  spaceId?: string;
  endpoint?: string;
  actorId?: string;
  assistantId?: string;
}

/**
 * Deployment input as it arrives at runtime: plain values or schemastery
 * volatile references (`{ get() }`) — the resolvers unwrap both.
 */
export type DeploymentInput = { [K in keyof DeploymentConfig]: unknown };

export interface ResolvedMemoryConfig extends Required<DeploymentConfig> {
  enabled: boolean;
  timeoutMs: number;
  rerank: boolean;
  recall: RecallConfig;
  tools: ToolsConfig;
}

/** Builtin memory strategies accepted by the AgentArts memory backend. */
export const STRATEGY_TYPES = ['semantic', 'episodic', 'user_preference', 'summary', 'procedural'];

/**
 * How recall participates in a turn.
 *
 * - `auto`: search before each turn's first step and prepend the best hits.
 * - `tool`: no injection; the model is told the memory exists and decides
 *   whether to call `huawei_memory_search`.
 * - `off`: no injection and no hint; the tools stay available if enabled.
 */
export const RECALL_MODES: readonly RecallMode[] = ['auto', 'tool', 'off'];

/** Memory space id. Required for any cloud call. */
export const ENV_SPACE_ID = 'AGENTARTS_MEMORY_SPACE_ID';

/** Data-plane base URL override. */
export const ENV_ENDPOINT = 'AGENTARTS_MEMORY_DATA_ENDPOINT';

/** `actor_id` used for storage and recall; must equal the writer's actor id. */
export const ENV_USER_ID = 'AGENTARTS_MEMORY_USER_ID';

/** Search reranking toggle (`1`/`true` on, `0`/`false` off). */
export const ENV_RERANK = 'AGENTARTS_MEMORY_RERANK';

/** Default actor id when neither the environment nor the config sets one. */
export const DEFAULT_ACTOR_ID = 'dsh-user';

/**
 * Shared rerank default: off. Used both when resolving the config row and
 * when the wire layer meets an unset `rerank`, so the plugin line always
 * carries an explicit value — the backend's own default (on) never applies.
 * The row, `AGENTARTS_MEMORY_RERANK=1/true`, or an explicit caller value
 * still turns reranking on.
 */
export const DEFAULT_RERANK = false;

/**
 * Raw, unvalidated config row shape accepted by {@link resolveConfig}. Fields
 * may arrive as plain values or as schemastery volatile references
 * (`{ get() }`); the resolvers unwrap both, so the declared types stay loose.
 */
export interface RawMemoryConfig {
  enabled?: unknown;
  timeoutMs?: unknown;
  rerank?: unknown;
  recall?: {
    mode?: unknown;
    timeoutMs?: unknown;
    topK?: unknown;
    minScore?: unknown;
    tokenBudget?: unknown;
    cacheMs?: unknown;
    minQueryChars?: unknown;
    preferenceTokenBudget?: unknown;
  };
  tools?: { enabled?: unknown };
}

/** Unwrap a schemastery volatile reference ({ get() }) into its current value. */
function unwrap(value: unknown): unknown {
  if (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { get?: unknown }).get === 'function'
  ) {
    return (value as { get(): unknown }).get();
  }
  return value;
}

function asString(value: unknown, fallback = ''): string {
  const raw = unwrap(value);
  return typeof raw === 'string' ? raw.trim() : fallback;
}

function asBool(value: unknown, fallback: boolean): boolean {
  const raw = unwrap(value);
  return typeof raw === 'boolean' ? raw : fallback;
}

function asNumber(value: unknown, key: keyof typeof MEMORY_LIMITS): number {
  const { fallback, min, max } = MEMORY_LIMITS[key];
  const raw = unwrap(value);
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, raw));
}

/**
 * Parse `AGENTARTS_MEMORY_RERANK`. Unset/unknown values fall back to `fallback`.
 *
 * @param env - environment source
 * @param fallback - value when the variable is absent or not boolean-like
 */
export function resolveRerank(env: Record<string, string | undefined>, fallback = DEFAULT_RERANK): boolean {
  const value = asString(env[ENV_RERANK]).toLowerCase();
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  return fallback;
}

/**
 * Resolve a raw bundle config into a fully defaulted configuration.
 *
 * Precedence is environment first, then the patch row, then the built-in
 * default. A hosted process is configured purely by exports; the row only
 * matters for a local run without them.
 *
 * @param raw - memory feature switches and limits
 * @param deployment - top-level plugin row
 * @param env - environment source
 * @returns resolved configuration
 */
export function resolveConfig(
  raw: RawMemoryConfig | undefined,
  env: Record<string, string | undefined>,
  deployment: DeploymentInput = {},
): ResolvedMemoryConfig {
  const r = raw ?? {};
  const recall = r.recall ?? {};
  const tools = r.tools ?? {};

  // `recall.mode` is the switch. With no mode set the default is `tool`: no
  // injection, and the model decides whether to search. An unknown mode
  // string falls back the same way as "no mode set".
  const modeRaw = asString(recall.mode).toLowerCase();
  const recallMode: RecallMode = RECALL_MODES.includes(modeRaw as RecallMode)
    ? (modeRaw as RecallMode)
    : 'tool';

  return {
    enabled: asBool(r.enabled, true),
    spaceId: asString(env[ENV_SPACE_ID]) || asString(deployment.spaceId),
    endpoint: asString(env[ENV_ENDPOINT]) || asString(deployment.endpoint),
    actorId: asString(env[ENV_USER_ID]) || asString(deployment.actorId) || DEFAULT_ACTOR_ID,
    assistantId: asString(deployment.assistantId) || 'dsh',
    timeoutMs: Math.round(asNumber(r.timeoutMs, 'searchTimeoutMs')),
    rerank: resolveRerank(env, asBool(r.rerank, DEFAULT_RERANK)),
    recall: {
      mode: recallMode,
      // Recall sits on the critical path of a turn, so it gets its own short
      // deadline instead of the explicit search timeout.
      timeoutMs: Math.round(asNumber(recall.timeoutMs, 'recallTimeoutMs')),
      topK: Math.round(asNumber(recall.topK, 'topK')),
      minScore: asNumber(recall.minScore, 'minScore'),
      tokenBudget: Math.round(asNumber(recall.tokenBudget, 'tokenBudget')),
      cacheMs: asNumber(recall.cacheMs, 'cacheMs'),
      minQueryChars: Math.round(asNumber(recall.minQueryChars, 'minQueryChars')),
      // First-experiment preference budget of RFC 0005; counts into the recall budget.
      preferenceTokenBudget: Math.round(
        asNumber(recall.preferenceTokenBudget, 'preferenceTokenBudget'),
      ),
    },
    tools: {
      enabled: asBool(tools.enabled, true),
    },
  };
}
