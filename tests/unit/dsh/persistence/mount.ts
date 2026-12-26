import { Context } from '@deepseek-ai/cordis';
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
    persistence: ctx.sessionPersistence,
    dispose: () => ctx.fiber.dispose(),
  };
}
