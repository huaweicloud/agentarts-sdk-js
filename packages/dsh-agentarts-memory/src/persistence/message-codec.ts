import {
  contentParts,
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
  encodeMessage(event: DshEvent, offset: number, extractAllowed?: boolean): MessageRow;
  decodeMessage(row: MessageRow & { seq: number }): DecodedEvent;
}

const projectContent = (message: { content?: unknown }): MessagePart[] | undefined =>
  contentParts(message, 'tool-call', (args) => args);

const restoreMessageContent = (message: { content?: unknown }, parts: MessagePart[]): void =>
  restoreContent(message, 'tool-call', (args) => args, parts);

function project(record: DshEvent['payload']): [MessagePart[] | undefined, string] {
  switch (record.type) {
    case 'user/message':
      return [projectContent(record.data), 'dsh.user.content'];
    case 'assistant/message':
      return [
        projectContent((record.data as { message?: { content?: unknown } }).message ?? {}),
        'dsh.message.content',
      ];
    case 'tool/call': {
      const part = toolPart(
        (record.data as { callId?: unknown }).callId,
        (record.data as { name?: unknown }).name,
        (record.data as { arguments?: unknown }).arguments,
      );
      if (!part) return [undefined, ''];
      delete (record.data as { callId?: unknown }).callId;
      delete (record.data as { name?: unknown }).name;
      delete (record.data as { arguments?: unknown }).arguments;
      return [[part], 'dsh.tool.call'];
    }
    case 'tool/result':
      return [
        resultParts(
          (record.data as { message?: { content?: unknown; toolCallId?: string } }).message ?? {},
        ),
        'dsh.tool.result',
      ];
    default:
      return [undefined, ''];
  }
}

function roleFor(record: DshEvent['payload']): string {
  if (record.type === 'user/message') return 'user';
  if (record.type === 'assistant/message') return 'assistant';
  if (record.type === 'tool/call' || record.type === 'tool/result') return 'tool';
  return 'system';
}

function dialogue(record: DshEvent['payload'], parts: MessagePart[] | undefined): boolean {
  return Boolean(
    parts?.some((part) => part.type === 'text' && part.text.trim()) &&
    record.surfaceOp === 'append' &&
    ((record.type === 'user/message' &&
      (record.data as { source?: { kind?: string } }).source?.kind === 'user') ||
      (record.type === 'assistant/message' &&
        !(record.data as { interrupted?: boolean }).interrupted)),
  );
}

function restore(
  record: DshEvent['payload'],
  { layout, parts }: { layout: string; parts: MessagePart[] },
): void {
  switch (layout) {
    case 'dsh.user.content':
      restoreMessageContent(record.data, parts);
      return;
    case 'dsh.message.content':
      restoreMessageContent(
        (record.data as { message?: { content?: unknown } }).message ?? {},
        parts,
      );
      return;
    case 'dsh.tool.result':
      restoreResult(
        (record.data as { message?: { content?: unknown; toolCallId?: string } }).message ?? {},
        parts,
      );
      return;
    case 'dsh.tool.call': {
      if (parts.length !== 1 || parts[0]?.type !== 'tool_call')
        throw new Error('Invalid DSH tool call layout');
      const {
        id,
        name,
        arguments: args,
      } = (parts[0] as { tool_call: { id: string; name: string; arguments: string } }).tool_call;
      Object.assign(record.data, { callId: id, name, arguments: args });
      return;
    }
    default:
      throw new Error('Unsupported message layout');
  }
}

// `extractAllowed` marks an extract-enabled ordinary append: messageRow then
// drops skip_extract only where the row fully qualifies. Every other caller —
// seeds, fork copies, receipt re-encodes — keeps the default of true.
function encodeMessageWith(
  identity: SessionIdentity | undefined,
): (event: DshEvent, offset: number, extractAllowed?: boolean) => MessageRow {
  return (event: DshEvent, offset: number, extractAllowed = false): MessageRow => {
    const payload = JSON.parse(JSON.stringify(event.payload)) as DshEvent['payload'];
    const rest = structuredClone(payload);
    const [parts, layout] = project(rest);
    return messageRow({
      codec: FORMAT,
      type: event.type,
      offset,
      payload,
      projection: parts && { parts, layout, rest },
      role: roleFor(payload),
      dialogue: dialogue(payload, parts),
      extractAllowed,
      identity,
    });
  };
}

function decodeMessage(row: MessageRow & { seq: number }): DecodedEvent {
  const { seq, type, payload, projection } = readMessageRow(row, FORMAT);
  if (projection) restore(payload as DshEvent['payload'], projection);
  const typed = payload as DshEvent['payload'];
  if (typed.type !== type || typed.seq !== seq)
    throw new Error('Invalid runtime message payload identity');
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
 * reports are attributed on the platform side. The default instance writes
 * the same rows as before the identity existed; decode never reads the fields.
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
