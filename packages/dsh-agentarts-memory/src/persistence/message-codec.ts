import {
  contentParts,
  eventMapping,
  extractableRow,
  harnessMeta,
  messageRow,
  readMessageRow,
  restoreContent,
  restoreResult,
  resultParts,
  toolPart,
  type MessagePart,
  type MessageRow,
  type SessionIdentity,
} from '../shared/message-parts.js';

/** The codec identifier of every row this codec writes. */
const FORMAT = 'dsh/v1';

/** One DSH session event as accepted by {@link dshCodec.encodeMessage}. */
export interface DshEvent {
  type: string;
  payload: {
    type: string;
    seq: number;
    time: number;
    surfaceOp?: string;
    data: Record<string, unknown>;
    [key: string]: unknown;
  };
}

/** One DSH session event as produced by {@link dshCodec.decodeMessage}. */
export interface DecodedEvent {
  id: string;
  seq: number;
  type: string;
  timestamp: string;
  payload: DshEvent['payload'];
}

/** The DSH message codec: DSH session events ↔ AgentArts message rows. */
export interface DshCodec {
  format: string;
  /** Platform identity stamped on created Sessions and every encoded row. */
  identity?: SessionIdentity;
  /**
   * Encode one event. `identity` overrides the codec's own for this row —
   * provider mode stamps each writer's resolved identity there.
   */
  encodeMessage(
    event: DshEvent,
    offset: number,
    extractAllowed?: boolean,
    identity?: SessionIdentity,
  ): MessageRow;
  decodeMessage(row: MessageRow & { seq: number }): DecodedEvent;
}

type EventData = DshEvent['payload']['data'];

interface Projection {
  project(data: EventData): MessagePart[] | undefined;
  restore(data: EventData, parts: MessagePart[]): void;
}

const messageOf = (data: EventData) =>
  (data.message as { content?: unknown; toolCallId?: string } | undefined) ?? {};

function contentProjection(select: (data: EventData) => { content?: unknown }): Projection {
  return {
    project: (data) => contentParts(select(data), 'tool-call', (args) => args),
    restore: (data, parts) => restoreContent(select(data), 'tool-call', (args) => args, parts),
  };
}

// Keep both directions of each layout together. The row's event type selects
// the layout before any stored projection is applied to its payload.
const projections = new Map<string, Projection>([
  ['dsh.user.content', contentProjection((data) => data)],
  ['dsh.message.content', contentProjection(messageOf)],
  [
    'dsh.tool.result',
    {
      project: (data) => resultParts(messageOf(data)),
      restore: (data, parts) => restoreResult(messageOf(data), parts),
    },
  ],
  [
    'dsh.tool.call',
    {
      project(data) {
        const part = toolPart(data.callId, data.name, data.arguments);
        if (!part) return undefined;
        delete data.callId;
        delete data.name;
        delete data.arguments;
        return [part];
      },
      restore(data, parts) {
        if (parts.length !== 1 || parts[0]?.type !== 'tool_call')
          throw new Error('Invalid DSH tool call layout');
        const { id, name, arguments: args } = parts[0].tool_call;
        Object.assign(data, { callId: id, name, arguments: args });
      },
    },
  ],
]);

// `extractAllowed` marks an extract-enabled ordinary append: messageRow then
// drops skip_extract only where the row fully qualifies. Every other caller —
// seeds, fork copies, receipt re-encodes — leaves the parameter at its
// default of false, so those rows stay skip_extract=true (conservative).
function encodeMessageWith(
  identity: SessionIdentity | undefined,
): (
  event: DshEvent,
  offset: number,
  extractAllowed?: boolean,
  rowIdentity?: SessionIdentity,
) => MessageRow {
  return (event, offset, extractAllowed = false, rowIdentity): MessageRow => {
    const payload = JSON.parse(JSON.stringify(event.payload)) as DshEvent['payload'];
    const rest = structuredClone(payload);
    const { layout } = eventMapping(payload.type);
    const parts = layout && projections.get(layout)?.project(rest.data);
    return messageRow({
      codec: FORMAT,
      type: event.type,
      offset,
      payload,
      projection: layout && parts ? { parts, layout, rest } : undefined,
      extractAllowed,
      identity: rowIdentity ?? identity,
    });
  };
}

function decodeMessage(row: MessageRow & { seq: number }): DecodedEvent {
  const { seq, type, payload, projection } = readMessageRow(row, FORMAT);
  const typed = payload as DshEvent['payload'];
  if (typed.type !== type || typed.seq !== seq)
    throw new Error('Invalid runtime message payload identity');
  const mapping = eventMapping(type);
  if (row.role !== mapping.role) throw new Error('Invalid runtime message role');
  if (projection) {
    const handler = projections.get(projection.layout);
    if (!handler || projection.layout !== mapping.layout)
      throw new Error('Unsupported message layout');
    handler.restore(typed.data, projection.parts);
  }
  if (typeof row.skip_extract !== 'boolean') throw new Error('Invalid skip_extract');
  // Legacy marked rows re-derive their frozen copy even when extraction was
  // skipped, so a tampered copy can never be restored at all.
  if ((!row.skip_extract || harnessMeta(row)?.extract !== undefined) && !extractableRow(row, typed))
    throw new Error('Invalid runtime message extraction copy or skip_extract');
  return {
    id: 'dsh:' + seq,
    seq,
    type,
    timestamp: new Date(typed.time).toISOString(),
    payload: typed,
  };
}

/**
 * Build a codec whose rows carry the platform identity, so the Sessions it
 * reports are attributed on the platform side. The identity-free instance
 * writes rows without `actor_id`/`assistant_id`; decode never reads the fields.
 *
 * @param identity - actor/assistant stamped on every encoded row
 */
export function createDshCodec(identity?: SessionIdentity): DshCodec {
  return {
    format: FORMAT,
    identity,
    encodeMessage: encodeMessageWith(identity),
    decodeMessage,
  };
}

/** The identity-free codec: rows without `actor_id`/`assistant_id`. */
export const dshCodec: DshCodec = createDshCodec();
