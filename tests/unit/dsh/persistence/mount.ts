import { Context } from '@deepseek-ai/cordis';
import '@deepseek-ai/dsh-session-persistence';
import { dshCodec } from '../../../../packages/dsh-agentarts-memory/src/persistence/message-codec.js';
import { DshSessionPersistence } from '../../../../packages/dsh-agentarts-memory/src/persistence/session-persistence.js';
import {
  SessionJournal,
  type MemoryStore,
} from '../../../../packages/dsh-agentarts-memory/src/persistence/journal.js';

/** Mount the persistence service on a fresh Cordis context over a fake store. */
export async function mountPersistence(store: unknown) {
  const ctx = new Context();
  await ctx.plugin(DshSessionPersistence, new SessionJournal(store as MemoryStore, dshCodec));
  return {
    // ctx.plugin resolves the service as its own concrete class here; cast
    // through the registration so the declared SessionPersistence typing of
    // ctx.sessionPersistence does not erase the DSH-adapter surface.
    persistence: ctx.sessionPersistence as DshSessionPersistence,
    dispose: () => ctx.fiber.dispose(),
  };
}
