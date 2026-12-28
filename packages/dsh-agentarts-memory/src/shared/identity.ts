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
 * `resolve` answers "which platform identity owns this DSH session id" — it
 * is a property of the session, not of the caller. Return `undefined` for a
 * new child to inherit its parent binding. Throw to reject even inheritance.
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

function sameIdentity(a: SessionIdentity, b: SessionIdentity): boolean {
  return a.actorId === b.actorId && (a.assistantId ?? '') === (b.assistantId ?? '');
}

function changedIdentity(sessionId: string): SessionIdentityError {
  return new SessionIdentityError(
    `Session ${sessionId} identity changed while its writer was open`,
    'SESSION_IDENTITY_CONFLICT',
  );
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

/**
 * Constructor argument of {@link SessionIdentities}: either the fixed
 * settings above, or a `live` reader consulted on every operation so edits to
 * the volatile settings fields (identity.mode, actorId, assistantId) reach
 * subsequent resolutions without a plugin restart.
 */
export type SessionIdentitiesArgument =
  SessionIdentitiesOptions | { live: () => SessionIdentitiesOptions };

/**
 * One plugin instance's platform-identity policy.
 *
 * Static mode answers every question with the configured actor/assistant
 * pair. Provider mode trusts the host's {@link MemoryIdentityProvider}
 * binding per DSH session id: writers
 * resolve once and keep a fixed identity for their lifetime, and operations
 * that cannot confirm an identity are refused instead of falling back.
 *
 * The open writer identity constrains subsequent provider answers, including
 * before a search can use its cache. With a `live` reader, a settings change
 * governs every subsequent resolution (a writer opened before the change
 * keeps raising a conflict, which is the safe outcome).
 */
export class SessionIdentities {
  #fixed?: SessionIdentitiesOptions;
  #live?: () => SessionIdentitiesOptions;
  #writers = new Map<string, MemoryIdentity>();
  // Only a newly created, explicitly unbound child may inherit. Remember its
  // source for the lifetime of that writer, never across unrelated reopens.
  #inherited = new WeakMap<MemoryIdentity, string>();

  constructor(argument: SessionIdentitiesArgument) {
    if ('live' in argument && typeof argument.live === 'function') {
      this.#live = argument.live;
    } else {
      const { mode, actorId, assistantId, provider } = argument as SessionIdentitiesOptions;
      if (actorId.trim() === '') throw new Error('A static memory identity requires an actorId');
      if (mode === 'provider' && provider === undefined) {
        throw new Error('Provider identity mode requires a memoryIdentity service');
      }
      this.#fixed = { mode, actorId, assistantId, provider };
    }
  }

  /** The settings in force for this operation (fixed snapshot or live read). */
  get #settings(): SessionIdentitiesOptions {
    return this.#fixed ?? this.#live!();
  }

  get mode(): IdentityMode {
    return this.#settings.mode;
  }

  /** The static identity under the settings in force right now. */
  get #staticIdentity(): MemoryIdentity {
    const { actorId, assistantId } = this.#settings;
    if (actorId.trim() === '') throw new Error('A static memory identity requires an actorId');
    return assistantId.trim() !== '' ? { actorId, assistantId } : { actorId };
  }

  /** Record the fixed identity of a writer this process opened. */
  bindWriter(sessionId: string, identity: MemoryIdentity): void {
    this.#writers.set(sessionId, identity);
  }

  /** Drop a writer's registration; a newer binding for the id survives. */
  unbindWriter(sessionId: string, identity: MemoryIdentity): void {
    if (this.#writers.get(sessionId) === identity) this.#writers.delete(sessionId);
  }

  /** Verify the current binding even when a writer or a recall cache is warm. */
  async searchIdentity(sessionId: string | undefined): Promise<MemoryIdentity | undefined> {
    try {
      if (sessionId) return await this.resolveWriter(sessionId);
      return this.mode === 'static' ? this.#staticIdentity : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Re-confirm that `identity` is still the session's binding — the check
   * search paths run again after their awaits (the HTTP query, the session
   * reads) before returning anything to the caller. A binding revoked or
   * changed while a search was in flight must not leak its results into the
   * session anymore. The static identity can also change through settings.
   */
  async confirmBinding(sessionId: string | undefined, identity: MemoryIdentity): Promise<boolean> {
    const current = await this.searchIdentity(sessionId);
    return current !== undefined && sameIdentity(current, identity);
  }

  /** Refuse to append with a static identity that no longer matches the writer. */
  assertStaticBinding(sessionId: string, writer: SessionIdentity | undefined): void {
    if (this.mode === 'static' && writer && !sameIdentity(this.#staticIdentity, writer)) {
      throw changedIdentity(sessionId);
    }
  }

  async resolveWriter(
    sessionId: string,
    parent?: { sessionId: string },
    visited = new Set<string>(),
  ): Promise<MemoryIdentity> {
    const settings = this.#settings;
    const writer = this.#writers.get(sessionId);
    if (settings.mode === 'static') {
      const bound = this.#staticIdentity;
      if (writer && !sameIdentity(bound, writer)) throw changedIdentity(sessionId);
      return bound;
    }
    if (settings.provider === undefined) {
      throw new SessionIdentityError(
        'Provider identity mode requires a memoryIdentity service',
        'SESSION_IDENTITY_UNBOUND',
      );
    }
    if (visited.has(sessionId))
      throw new SessionIdentityError('Circular session ancestry', 'SESSION_IDENTITY_UNBOUND');
    visited.add(sessionId);
    const parentId = parent?.sessionId ?? (writer && this.#inherited.get(writer));
    let bound: MemoryIdentity | undefined;
    try {
      const raw = await settings.provider.resolve(sessionId);
      if (raw === undefined && parentId && parentId !== sessionId) {
        // An error or malformed answer is never permission to inherit.
        const owner = await this.resolveWriter(parentId, undefined, visited);
        bound = { ...owner };
        this.#inherited.set(bound, parentId);
      } else {
        bound = normalizeIdentity(raw, settings.assistantId);
      }
    } catch {
      bound = undefined;
    }
    if (!bound) {
      throw new SessionIdentityError(
        `No confirmed memory identity for DSH session ${sessionId}`,
        'SESSION_IDENTITY_UNBOUND',
      );
    }
    if (writer && !sameIdentity(writer, bound)) throw changedIdentity(sessionId);
    return bound;
  }

  async allowExtraction(sessionId: string, writer: SessionIdentity | undefined): Promise<boolean> {
    const bound = await this.searchIdentity(sessionId);
    return !!bound && bound.actorId === writer?.actorId && bound.assistantId === writer.assistantId;
  }

  /** Check ownership before requesting any part of the message stream. */
  assertOwnership(
    session: {
      actor_id?: unknown;
      assistant_id?: unknown;
      actorId?: unknown;
      assistantId?: unknown;
    },
    identity: SessionIdentity,
    id: string,
  ): void {
    if (this.#settings.mode === 'static') return;
    const actor = session.actor_id ?? session.actorId;
    const assistant = session.assistant_id ?? session.assistantId;
    if (typeof actor !== 'string' || !actor.trim()) {
      throw new SessionIdentityError(
        `Session ${id} has no stored owner`,
        'SESSION_IDENTITY_UNATTRIBUTED',
      );
    }
    if (actor !== identity.actorId || assistant !== identity.assistantId) {
      throw new SessionIdentityError(
        `Session ${id} identity mismatch`,
        'SESSION_IDENTITY_CONFLICT',
      );
    }
  }
}
