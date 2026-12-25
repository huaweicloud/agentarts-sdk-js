/**
 * Memory-feature configuration resolution and the capability switches.
 *
 * Deployment coordinates (space, region, endpoint, actor) are read from the
 * environment first, because that is the only channel a hosted DSH process is
 * given at runtime; the values in the bundle patch row act as a local fallback.
 * The environment names match the AgentArts memory toolkit, so one set of
 * exports configures the memory features, the MCP server and the hook scripts
 * alike:
 *
 * | variable | required | meaning |
 * | --- | --- | --- |
 * | `HUAWEICLOUD_SDK_MEMORY_API_KEY` | yes | data-plane API key (Bearer) |
 * | `AGENTARTS_MEMORY_SPACE_ID` | yes | memory space id |
 * | `HUAWEICLOUD_SDK_REGION` / `HUAWEICLOUD_REGION` / `OS_REGION_NAME` | no | region, default `cn-southwest-2` |
 * | `AGENTARTS_MEMORY_DATA_ENDPOINT` | no | data-plane URL override |
 * | `AGENTARTS_MEMORY_USER_ID` | no | `actor_id` stamped on Sessions and message rows of both layers; must match the writer or recall silently returns nothing |
 * | `AGENTARTS_MEMORY_RERANK` | no | `1`/`true` on, `0`/`false` off, default on |
 *
 * Every value is validated here, which keeps `apply()` total — a bad config
 * degrades to defaults plus a warning rather than a failed activation.
 *
 * @module dsh-agentarts-memory/memory/memory-config
 */

/** How recall participates in a turn. */
export type RecallMode = 'auto' | 'tool' | 'off';

/** One search hit, normalized from the wire response. */
export interface RecallConfig {
  mode: RecallMode;
  enabled: boolean;
  timeoutMs: number;
  topK: number;
  minScore: number;
  tokenBudget: number;
  cacheMs: number;
  minQueryChars: number;
}

/** Tools switch. */
export interface ToolsConfig {
  enabled: boolean;
}

/** The resolved memory-feature configuration produced by {@link resolveConfig}. */
export interface ResolvedMemoryConfig {
  enabled: boolean;
  spaceId: string;
  apiKeyEnv: string;
  region: string;
  endpoint: string;
  actorId: string;
  assistantId: string;
  timeoutMs: number;
  rerank: boolean;
  recall: RecallConfig;
  tools: ToolsConfig;
}

/** Readiness of the memory features: a space id and an API key. */
export type Readiness = { ok: true } | { ok: false; reason: string };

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

/** Environment variable the AgentArts Memory data plane uses for its API key. */
export const DEFAULT_API_KEY_ENV = 'HUAWEICLOUD_SDK_MEMORY_API_KEY';

/** Memory space id. Required for any cloud call. */
export const ENV_SPACE_ID = 'AGENTARTS_MEMORY_SPACE_ID';

/** Region chain, same precedence as `agentarts-sdk`'s `getRegion()`. */
export const ENV_REGION = 'HUAWEICLOUD_SDK_REGION';
export const ENV_REGION_ALT = 'HUAWEICLOUD_REGION';
export const ENV_REGION_OS = 'OS_REGION_NAME';

/** Data-plane base URL override. */
export const ENV_ENDPOINT = 'AGENTARTS_MEMORY_DATA_ENDPOINT';

/** `actor_id` used for recall and capture; must equal the writer's actor id. */
export const ENV_USER_ID = 'AGENTARTS_MEMORY_USER_ID';

/** Search reranking toggle (`1`/`true` on, `0`/`false` off). */
export const ENV_RERANK = 'AGENTARTS_MEMORY_RERANK';

/** Default data-plane region (same as the SDK). */
export const DEFAULT_REGION = 'cn-southwest-2';

/** Default actor id when neither the environment nor the config sets one. */
export const DEFAULT_ACTOR_ID = 'dsh-user';

/** Raw, unvalidated config row shape accepted by {@link resolveConfig}. */
export interface RawMemoryConfig {
  enabled?: boolean;
  spaceId?: string;
  apiKeyEnv?: string;
  region?: string;
  endpoint?: string;
  actorId?: string;
  assistantId?: string;
  timeoutMs?: number;
  rerank?: boolean;
  recall?: {
    mode?: string;
    enabled?: boolean;
    timeoutMs?: number;
    topK?: number;
    minScore?: number;
    tokenBudget?: number;
    cacheMs?: number;
    minQueryChars?: number;
  };
  tools?: { enabled?: boolean };
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function asNumber(
  value: unknown,
  fallback: number,
  { min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY } = {},
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * Resolve the data-plane region: `HUAWEICLOUD_SDK_REGION` > `HUAWEICLOUD_REGION`
 * > `OS_REGION_NAME` > the patch row's `region` > `cn-southwest-2`.
 *
 * @param raw - bundle patch config
 * @param env - environment source
 * @returns the region
 */
export function resolveRegion(
  raw: RawMemoryConfig | undefined,
  env: Record<string, string | undefined>,
): string {
  const r = raw ?? {};
  return (
    asString(env[ENV_REGION]) ||
    asString(env[ENV_REGION_ALT]) ||
    asString(env[ENV_REGION_OS]) ||
    asString(r.region) ||
    DEFAULT_REGION
  );
}

/**
 * Parse `AGENTARTS_MEMORY_RERANK`. Unset/unknown values fall back to `fallback`.
 *
 * @param env - environment source
 * @param fallback - value when the variable is absent or not boolean-like
 */
export function resolveRerank(env: Record<string, string | undefined>, fallback = true): boolean {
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
 * @param raw - config object from the bundle patch row.
 * @param env - environment source
 * @returns resolved configuration
 */
export function resolveConfig(
  raw: RawMemoryConfig | undefined,
  env: Record<string, string | undefined>,
): ResolvedMemoryConfig {
  const r = raw ?? {};
  const recall = r.recall ?? {};
  const tools = r.tools ?? {};

  // `recall.mode` is the switch. With no mode set the default is `tool`: no
  // injection, and the model decides whether to search. The older boolean still
  // works: `enabled: true` means `auto`, `enabled: false` means `off`. An
  // unknown mode string falls back the same way as "no mode set".
  const modeRaw = asString(recall.mode).toLowerCase();
  const legacyEnabled = typeof recall.enabled === 'boolean' ? recall.enabled : undefined;
  const recallMode: RecallMode = RECALL_MODES.includes(modeRaw as RecallMode)
    ? (modeRaw as RecallMode)
    : legacyEnabled === undefined
      ? 'tool'
      : legacyEnabled
        ? 'auto'
        : 'off';

  return {
    enabled: asBool(r.enabled, true),
    spaceId: asString(env[ENV_SPACE_ID]) || asString(r.spaceId),
    apiKeyEnv: asString(r.apiKeyEnv) || DEFAULT_API_KEY_ENV,
    region: resolveRegion(r, env),
    // Empty: gateway falls back to $AGENTARTS_MEMORY_DATA_ENDPOINT (already
    // folded in here) and finally the region default.
    endpoint: asString(env[ENV_ENDPOINT]) || asString(r.endpoint),
    actorId: asString(env[ENV_USER_ID]) || asString(r.actorId) || DEFAULT_ACTOR_ID,
    assistantId: asString(r.assistantId) || 'dsh',
    timeoutMs: asNumber(r.timeoutMs, 5000, { min: 100, max: 120000 }),
    rerank: resolveRerank(env, asBool(r.rerank, true)),
    recall: {
      mode: recallMode,
      enabled: recallMode !== 'off',
      // Recall sits on the critical path of a turn, so it gets its own short
      // deadline instead of the write/capture timeout.
      timeoutMs: Math.round(asNumber(recall.timeoutMs, 1000, { min: 100, max: 120000 })),
      topK: Math.round(asNumber(recall.topK, 5, { min: 1, max: 50 })),
      minScore: asNumber(recall.minScore, 0.35, { min: 0, max: 1 }),
      tokenBudget: Math.round(asNumber(recall.tokenBudget, 600, { min: 50, max: 8000 })),
      cacheMs: asNumber(recall.cacheMs, 60000, { min: 0, max: 3600000 }),
      minQueryChars: Math.round(asNumber(recall.minQueryChars, 8, { min: 0, max: 2000 })),
    },
    tools: {
      enabled: asBool(tools.enabled, true),
    },
  };
}

/**
 * Whether the memory features can talk to the cloud at all: a space id and an
 * API key.
 *
 * @param config - resolved configuration
 * @param env - environment source
 */
export function checkReady(
  config: ResolvedMemoryConfig,
  env: Record<string, string | undefined>,
  options: { sharedTransport?: boolean } = {},
): Readiness {
  if (!config.enabled)
    return { ok: false, reason: 'memory features disabled (memory.enabled: false)' };
  if (config.spaceId === '') {
    return { ok: false, reason: `space id is not set (export ${ENV_SPACE_ID})` };
  }
  // The shared transport carries the journal's credentials (API key or IAM
  // metadata signing), so the features need no separate key of their own.
  if (!options.sharedTransport && (env[config.apiKeyEnv] ?? '') === '') {
    return { ok: false, reason: `environment variable ${config.apiKeyEnv} is empty` };
  }
  return { ok: true };
}

/**
 * One-line human readable summary of the switches.
 *
 * @param config - resolved configuration
 */
export function describeSwitches(config: ResolvedMemoryConfig): string {
  const flag = (on: boolean) => (on ? 'on' : 'off');
  return [
    `plugin ${flag(config.enabled)}`,
    `tools ${flag(config.tools.enabled)}`,
    `recall ${config.recall.mode}`,
  ].join(' · ');
}
