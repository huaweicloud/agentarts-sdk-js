import { isDeepStrictEqual } from 'node:util';
import { matchesOwner } from '../shared/identity.js';
import { foreignRow, harnessMeta, type MessageRow, type SessionIdentity } from '../shared/message-parts.js';
import { SessionStoreError } from '../shared/session-store-error.js';
import type { DecodedEvent, DshCodec, DshEvent } from './message-codec.js';

/** The receipt of one append: the accepted rows in order. */
export interface AppendReceipt {
  count: number;
  messages: Array<{ seq: number; id?: string; [key: string]: unknown }>;
}

function positionConflict(position: number): SessionStoreError {
  return new SessionStoreError(
    'conflict',
    `Committed messages after prev_seq=${position} do not match the pending batch`,
    { code: 'SESSION_MESSAGE_POSITION_CONFLICT' },
  );
}

/**
 * Validate one append receipt. `expected` holds the original request's
 * per-row booleans; the receipt is then confirmed only when every row
 * matches exactly. Without `expected` (historical reads) any boolean is
 * accepted, and a false row must still qualify as extractable.
 */
export function decodeReceipt(
  codec: DshCodec,
  receipt: AppendReceipt,
  start: number,
  count: number,
  expected?: boolean[],
  identity?: SessionIdentity,
): { events: DecodedEvent[] } {
  if (
    receipt.count !== count ||
    !Array.isArray(receipt.messages) ||
    receipt.messages.length !== count
  ) {
    throw new Error('Incomplete runtime message receipt');
  }
  const events = receipt.messages.map((row, index) => {
    const messageRow = row as unknown as MessageRow & { seq: number };
    // A row without this codec's marker was not written here: it belongs to
    // another writer that appends to the same cloud Session. Reporting it as
    // a lost skip_extract flag would send the operator after the wrong bug.
    if (harnessMeta(messageRow)?.codec !== codec.format) throw foreignRow();
    if (
      (messageRow.skip_extract !== true && messageRow.skip_extract !== false) ||
      (expected !== undefined && messageRow.skip_extract !== expected[index])
    ) {
      throw new Error('AgentArts did not preserve skip_extract');
    }
    if (identity && !matchesOwner(messageRow, identity)) {
      throw positionConflict(start + index);
    }
    if (messageRow.seq !== start + index + 1)
      throw new Error('Invalid runtime message receipt position');
    return codec.decodeMessage(messageRow);
  });
  return { events };
}

export function verifyCommittedEvents(
  events: DecodedEvent[],
  records: DshEvent[],
  start: number,
): void {
  if (
    events.some(
      (event, index) =>
        event.type !== records[index]!.type ||
        !isDeepStrictEqual(event.payload, records[index]!.payload),
    )
  ) {
    throw positionConflict(start);
  }
}
