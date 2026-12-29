import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createDshCodec, type DshEvent } from './persistence/message-codec.js';
import type { AgentArtsMemoryClient } from './shared/agentarts-memory-client.js';
import type { MemoryIdentity } from './shared/identity.js';
import type { MessageRow } from './shared/message-parts.js';
import { SessionStoreError } from './shared/session-store-error.js';

export const CLEANUP_TIMEOUT_MS = 2500;

export class ProbeCleanupError extends Error {
  constructor(
    readonly sessionId: string,
    cause: unknown,
  ) {
    super('Could not confirm storage probe cleanup', { cause });
  }
}

interface Marker extends MemoryIdentity {
  kind: 'dsh-check';
  session: string;
  nonce: string;
}

interface ProbeSession {
  id?: string;
  actor_id?: string;
  assistant_id?: string;
  space_id?: string;
  meta?: { probe?: Marker };
}

/** A partial create reply may omit fields. A conflicting value always fails. */
function verified(session: ProbeSession | null, marker: Marker, space: string): boolean {
  const fields = [
    [session?.id, marker.session],
    [session?.actor_id, marker.actorId],
    [session?.assistant_id, marker.assistantId],
    [session?.meta?.probe, marker],
    [session?.space_id ?? space, space],
  ];
  if (
    fields.some(([value, expected]) => value !== undefined && !isDeepStrictEqual(value, expected))
  )
    throw new Error("The created Session is not the probe's own");
  return fields.every(([value, expected]) => value !== undefined || expected === undefined);
}

/** A lost create response needs proof of ownership before DELETE. Never retry a delete. */
async function cleanup(client: AgentArtsMemoryClient, marker: Marker, confirmed: boolean) {
  const signal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS);
  const id = marker.session;
  try {
    if (!confirmed) {
      const session: ProbeSession = await client.getSession(id, signal);
      const stored = session?.meta?.probe;
      if (!stored?.nonce) throw new Error('Missing probe marker');
      if (stored.nonce !== marker.nonce) return;
      if (session.id !== id || stored.session !== id || stored.kind !== marker.kind)
        throw new Error('Inconsistent probe marker');
    }
    await client.deleteSession(id, undefined, signal);
  } catch (error) {
    if (error instanceof SessionStoreError && error.code === 'AgentArts.01020005') return;
    throw new ProbeCleanupError(id, error);
  }
}

/** Use the same session and message contract as normal writes, without a directory marker. */
export async function probeStorage(
  client: AgentArtsMemoryClient,
  identity: MemoryIdentity,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const id = 'dsh-check-' + randomUUID();
  const marker: Marker = {
    kind: 'dsh-check',
    session: id,
    nonce: randomUUID(),
    actorId: identity.actorId,
    ...(identity.assistantId && { assistantId: identity.assistantId }),
  };
  const { space } = client.currentTarget();
  const codec = createDshCodec(identity);
  const event: DshEvent = {
    type: 'user/message',
    payload: {
      type: 'user/message',
      seq: 0,
      time: Date.now(),
      surfaceOp: 'append',
      data: {
        id: 'probe',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'AgentArts storage probe' }],
      },
    },
  };
  const message = codec.encodeMessage(event, 0, false);
  const matches = (rows: (MessageRow & { seq: number })[]) => {
    if (!Array.isArray(rows) || rows.length !== 1) return false;
    const [row] = rows;
    return (
      row?.seq === 1 &&
      row.skip_extract === true &&
      row.actor_id === identity.actorId &&
      row.assistant_id === identity.assistantId &&
      isDeepStrictEqual(codec.decodeMessage(row).payload, event.payload)
    );
  };
  let session: ProbeSession;
  try {
    session = await client.createSession(
      {
        id,
        actor_id: identity.actorId,
        assistant_id: identity.assistantId,
        meta: { probe: marker },
      },
      undefined,
      signal,
    );
  } catch (error) {
    // A refused create (4xx other than 408) cannot have committed, so there is
    // nothing to remove. Any other failure is ambiguous: the nonce read inside
    // cleanup proves ownership before the delete.
    const refused =
      error instanceof SessionStoreError &&
      error.status !== undefined &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408;
    if (!refused) await cleanup(client, marker, false);
    throw error;
  }
  let confirmed = false;
  try {
    confirmed =
      verified(session, marker, space) ||
      verified(await client.getSession(id, signal), marker, space);
    if (!confirmed) throw new Error('Missing storage probe identity');
    const receipt = await client.appendMessages(
      id,
      {
        prev_seq: 0,
        idempotency_key: randomUUID(),
        messages: [message],
      },
      undefined,
      undefined,
      signal,
    );
    if (receipt?.count !== 1 || !matches(receipt.messages))
      throw new Error('The append receipt does not confirm the probe row');
    const page = await client.listMessages(id, { offset: 0, limit: 1, signal });
    if (page?.offset !== 0 || page.total !== 1 || !matches(page.items))
      throw new Error('The read-back row does not match the probe row');
  } finally {
    // A step that stalls past the abort leaves this finally to run the
    // cleanup; the cleanup's own deadline (not the stalled step) bounds it.
    await cleanup(client, marker, confirmed);
  }
}
