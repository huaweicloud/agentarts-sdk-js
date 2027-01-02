import type { SessionIdentity } from './message-parts.js';
import { SessionStoreError } from './session-store-error.js';

/**
 * The Cordis service name for the host's
 * {@link MemoryIdentityProvider}, consumed with `ctx.get('memoryIdentity')`.
 */
export const MEMORY_IDENTITY_SERVICE = 'memoryIdentity';

/**
 * The platform identity one DSH session acts under: `actor_id` and optional
 * `assistant_id` on the AgentArts wire. A host that serves many platform
 * actors from one process binds one identity per DSH session id.
 */
export interface MemoryIdentity {
  /** Platform actor the session's rows, extraction and searches are attributed to. */
  actorId: string;
  /**
   * Platform assistant attributed alongside the actor. When the provider
   * leaves it unset, the plugin's configured `assistantId` applies.
   */
  assistantId?: string;
}

/**
 * The host-supplied binding of DSH session ids to {@link MemoryIdentity}.
 *
 * Each session id has one owner. Use a new id for a new actor or assistant.
 * Open handles share that owner until the last one closes. Return `undefined`
 * for a new child to inherit its parent binding. Throw to reject inheritance.
 */
export interface MemoryIdentityProvider {
  resolve(sessionId: string): Promise<MemoryIdentity | undefined>;
}

/** How the plugin resolves the identity of a session. */
export type IdentityMode = 'static' | 'provider';

/**
 * A collision-free map key for one identity. A plain `a|b` join lets an
 * `actorId` containing the separator collide with a different pair; the JSON
 * tuple cannot.
 */
export function identityKey(identity: { actorId: string; assistantId?: string }): string {
  return JSON.stringify([identity.actorId, identity.assistantId ?? '']);
}

/** Stable error codes of {@link SessionIdentityError}. */
export type SessionIdentityErrorCode =
  'SESSION_IDENTITY_UNBOUND' | 'SESSION_IDENTITY_CONFLICT' | 'SESSION_IDENTITY_UNATTRIBUTED';

/**
 * Refusal of an operation whose session identity cannot be confirmed: the
 * provider has no binding, the stored Session belongs to another actor, or a
 * Session has no stored actor. Never falls back to a shared
 * default actor.
 */
export class SessionIdentityError extends SessionStoreError {
  constructor(message: string, code: SessionIdentityErrorCode) {
    super('conflict', message, { code });
    this.name = 'SessionIdentityError';
  }
}

/**
 * Validate one provider result. A non-empty string `actorId` is required;
 * a blank or missing `assistantId` falls back to `fallbackAssistantId`.
 * Anything else (null, junk, empty actor) is unusable and yields `undefined`.
 *
 * @param raw - whatever the provider resolved
 * @param fallbackAssistantId - configured assistant applied when unset
 */
export function normalizeIdentity(
  raw: unknown,
  fallbackAssistantId?: string,
): MemoryIdentity | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const holder = raw as { actorId?: unknown; assistantId?: unknown };
  const actorId = typeof holder.actorId === 'string' ? holder.actorId.trim() : '';
  if (!actorId || (holder.assistantId !== undefined && typeof holder.assistantId !== 'string'))
    return undefined;
  const assistant = typeof holder.assistantId === 'string' ? holder.assistantId.trim() : '';
  const fallback = typeof fallbackAssistantId === 'string' ? fallbackAssistantId.trim() : '';
  const assistantId = assistant !== '' ? assistant : fallback;
  return assistantId !== '' ? { actorId, assistantId } : { actorId };
}

/** Constructor options of {@link SessionIdentities}. */
export interface SessionIdentitiesOptions {
  /** `static` keeps one configured identity; `provider` resolves per session. */
  mode: IdentityMode;
  /** The static identity's actor (already defaulted for standalone runs). */
  actorId: string;
  /** The configured assistant used when an identity leaves it unset. */
  assistantId: string;
  /** Required in provider mode; looked up from the Cordis service before this. */
  provider?: MemoryIdentityProvider;
}

interface StoredOwner {
  actor_id?: unknown;
  assistant_id?: unknown;
  actorId?: unknown;
  assistantId?: unknown;
}

/** Require the actor and every supplied spelling of each identity field to agree. */
export function matchesOwner(stored: StoredOwner, expected: SessionIdentity): boolean {
  return !!expected.actorId &&
    (stored.actor_id ?? stored.actorId) === expected.actorId &&
    (stored.assistant_id ?? stored.assistantId) === expected.assistantId &&
    (stored.actorId === undefined || stored.actorId === expected.actorId) &&
    (stored.assistantId === undefined || stored.assistantId === expected.assistantId);
}

/** Resolve an owner once for the lifetime of the open session. */
export class SessionIdentities {
  readonly #provider?: MemoryIdentityProvider;
  readonly #configured: MemoryIdentity;
  readonly #active = new Map<string, { owner: MemoryIdentity; handles: number }>();

  constructor(settings: SessionIdentitiesOptions) {
    if (!settings.actorId.trim()) throw new Error('A static memory identity requires an actorId');
    if (settings.mode === 'provider') {
      if (!settings.provider) throw new Error('Provider identity mode requires a memoryIdentity service');
      this.#provider = settings.provider;
    }
    const { actorId, assistantId } = settings;
    this.#configured = Object.freeze(assistantId.trim() ? { actorId, assistantId } : { actorId });
  }

  /** Readers and writers share a binding until the last handle closes. */
  retain(id: string, owner: MemoryIdentity): (() => void) | undefined {
    if (!this.#provider) return;
    const entry = this.#active.get(id) ?? { owner, handles: 0 };
    // Two concurrent opens may have resolved independently.
    if (entry.handles) this.assertOwnership(owner, entry.owner, id);
    else this.#active.set(id, entry);
    entry.handles++;
    return () => {
      entry.handles--;
      if (!entry.handles) this.#active.delete(id);
    };
  }

  /** A standalone query without an open session resolves once per operation. */
  async searchIdentity(sessionId: string | undefined): Promise<MemoryIdentity | undefined> {
    if (!this.#provider) return this.#configured;
    if (!sessionId) return undefined;
    try {
      return await this.resolve(sessionId);
    } catch {
      return undefined;
    }
  }

  async resolve(sessionId: string, parent?: MemoryIdentity): Promise<MemoryIdentity> {
    if (!this.#provider) return this.#configured;
    const owner = this.#active.get(sessionId)?.owner;
    if (owner) return owner;
    let bound: MemoryIdentity | undefined;
    try {
      const raw = await this.#provider.resolve(sessionId);
      // Only an explicitly unbound new child inherits its verified parent.
      bound = raw === undefined ? parent : normalizeIdentity(raw, this.#configured.assistantId);
    } catch {
      bound = undefined;
    }
    if (!bound) {
      throw new SessionIdentityError(
        `No confirmed memory identity for DSH session ${sessionId}`,
        'SESSION_IDENTITY_UNBOUND',
      );
    }
    return Object.freeze(bound);
  }

  /** Check ownership before requesting any part of the message stream. */
  assertOwnership(
    session: StoredOwner,
    identity: SessionIdentity,
    id: string,
  ): void {
    const actor = session.actor_id ?? session.actorId;
    if (typeof actor !== 'string' || !actor.trim()) {
      throw new SessionIdentityError(
        `Session ${id} has no stored owner`,
        'SESSION_IDENTITY_UNATTRIBUTED',
      );
    }
    if (!matchesOwner(session, identity)) {
      throw new SessionIdentityError(
        `Session ${id} identity mismatch`,
        'SESSION_IDENTITY_CONFLICT',
      );
    }
  }
}
