/**
 * Resolve the optional actor override for one exact DSH Session. Managed Chat's
 * turn-control supplies the current Chat user; standalone and legacy callers
 * return undefined and keep the plugin's environment > patch > default chain.
 * A null result means a subagent's ancestry is broken: callers must fail closed
 * rather than silently using another user's or the shared default actor.
 *
 * @module dsh-agentarts-memory/memory/actor
 */

import type { CordisContext } from '../types.js';
import type { ResolvedMemoryConfig } from './memory-config.js';

/** Reads the effective actor for a session from the host, when hosted. */
export type ActorResolver = (session: unknown) => string | null | undefined;

/**
 * @param ctx - Cordis plugin context
 * @returns a resolver for the managed-chat actor override of one session
 */
export function createActorResolver(ctx: CordisContext): ActorResolver {
  return (session: unknown): string | null | undefined => {
    const managed = typeof ctx.get === 'function' ? ctx.get('agentartsMemoryActor') : undefined;
    if (managed === undefined) return undefined;
    const actorId = (
      managed as { forSession(session: unknown): string | null | undefined }
    ).forSession(session);
    if (actorId === null || actorId === undefined) return actorId;
    return typeof actorId === 'string' && actorId.trim() !== '' ? actorId.trim() : undefined;
  };
}

/**
 * Effective actor used for cache partitioning and diagnostics.
 *
 * @param override - result of {@link createActorResolver}
 * @param config - resolved memory configuration
 * @returns the actor id, or null when the session has no usable actor
 */
export function effectiveActorId(
  override: string | null | undefined,
  config: ResolvedMemoryConfig,
): string | null {
  return override === null ? null : (override ?? config.actorId);
}
