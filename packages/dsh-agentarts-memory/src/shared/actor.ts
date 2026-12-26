import type { CordisContext } from '../types.js';

/**
 * Managed Chat binds the actor to the live Session after creation. A binding
 * can confirm the writer's identity, but cannot retarget an existing stream.
 * Missing ancestry and failed lookups must not fall back to a shared actor.
 */
export function matchesSessionActor(
  ctx: Pick<CordisContext, 'get'>,
  session: unknown,
  actorId: string,
): boolean {
  try {
    const managed = ctx.get?.('agentartsMemoryActor');
    if (managed === undefined) return true;
    const bound: unknown = managed.forSession(session);
    return bound === undefined || (typeof bound === 'string' && bound.trim() === actorId);
  } catch {
    return false;
  }
}
