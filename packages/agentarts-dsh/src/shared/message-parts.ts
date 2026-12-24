/** Message part limits of the AgentArts message wire format. */
const CHAR_LIMIT = 100000;
const PART_LIMIT = 10;

/** A native text part. */
export interface TextPart {
  type: 'text';
  text: string;
}

/** A native tool_call part. */
export interface ToolCallPart {
  type: 'tool_call';
  tool_call: { id: string; name: string; arguments: string };
}

/** A native tool_result part. */
export interface ToolResultPart {
  type: 'tool_result';
  tool_result: { tool_call_id: string; content: string };
}

/** A custom data part carrying one JSON fragment. */
export interface DataPart {
  type: 'data';
  data: { kind: 'custom'; content: string };
}

/** One part of a message row. */
export type MessagePart = TextPart | ToolCallPart | ToolResultPart | DataPart;

/** `meta.harness` of a message row written by this codec. */
export interface RowHarnessMeta {
  codec: string;
  type: string;
  encoding: 'projected' | 'raw';
  visibility: 'dialogue' | 'runtime';
}

/** One message row as accepted by the AgentArts data plane. */
export interface MessageRow {
  id: string;
  role: string;
  parts: MessagePart[];
  meta: string;
  skip_extract: boolean;
  seq?: number;
}

/** A message whose content blocks may be projected into native parts. */
interface ProjectableMessage {
  content?: unknown;
  toolCallId?: string;
}

export const messageId = (offset: number): string => 'hmsg-' + offset;

/**
 * Whether a string is legal as projected text: well-formed, NUL-free and
 * within the code-point limit.
 */
export function textFits(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !value.includes('\0') &&
    (value.length <= CHAR_LIMIT || [...value].length <= CHAR_LIMIT)
  );
}

/** Serialize tool-call arguments for a projected part, if they fit. */
export function toolPart(id: unknown, name: unknown, args: unknown): ToolCallPart | undefined {
  const valid = (value: unknown): value is string =>
    typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
  return valid(id) && valid(name) && textFits(args)
    ? { type: 'tool_call', tool_call: { id, name, arguments: args as string } }
    : undefined;
}

/**
 * Project a message's content blocks into native parts, deleting the
 * projected fields from the blocks in place. Returns undefined (projecting
 * nothing) when any block cannot be projected.
 */
export function contentParts(
  message: ProjectableMessage,
  toolType: string,
  serializeArguments: (args: unknown) => unknown,
): MessagePart[] | undefined {
  if (!Array.isArray(message.content) || !message.content.length) return undefined;
  const parts: MessagePart[] = [];
  for (const block of message.content as Array<Record<string, unknown>>) {
    if (block?.type === 'text' && textFits(block.text)) {
      parts.push({ type: 'text', text: block.text as string });
      delete block.text;
    } else if (block?.type === toolType) {
      const args = serializeArguments(block.arguments);
      const part = toolPart(block.id, block.name, args);
      if (!part) return undefined;
      parts.push(part);
      delete block.id;
      delete block.name;
      delete block.arguments;
    } else {
      return undefined;
    }
  }
  return parts;
}

/**
 * Project a single-text-block tool result message into a native tool_result
 * part, deleting the projected fields in place. Returns undefined when the
 * message is not exactly projectable.
 */
export function resultParts(message: ProjectableMessage): ToolResultPart[] | undefined {
  const blocks = message?.content as Array<Record<string, unknown>> | undefined;
  const block = blocks?.[0];
  const id = message?.toolCallId;
  if (
    (message?.content as unknown[] | undefined)?.length !== 1 ||
    block?.type !== 'text' ||
    Object.keys(block).length !== 2 ||
    !textFits(block.text) ||
    typeof id !== 'string' ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(id)
  ) {
    return undefined;
  }
  const result: ToolResultPart[] = [
    { type: 'tool_result', tool_result: { tool_call_id: id, content: block.text as string } },
  ];
  delete block.text;
  delete message.toolCallId;
  return result;
}

/** Split a JSON string into custom data parts without cutting surrogate pairs. */
function dataParts(value: unknown): DataPart[] {
  const serialized = JSON.stringify(value);
  const parts: DataPart[] = [];
  for (let start = 0; start < serialized.length; ) {
    let end = Math.min(start + CHAR_LIMIT, serialized.length);
    const last = serialized.charCodeAt(end - 1);
    if (end < serialized.length && last >= 0xd800 && last <= 0xdbff) end--;
    parts.push({ type: 'data', data: { kind: 'custom', content: serialized.slice(start, end) } });
    start = end;
  }
  return parts;
}

/** Write projected parts back into a message's content blocks. */
export function restoreContent(
  message: ProjectableMessage,
  toolType: string,
  parseArguments: (args: string) => unknown,
  parts: MessagePart[],
): void {
  if (!Array.isArray(message?.content) || (message.content as unknown[]).length !== parts.length) {
    throw new Error('Invalid message content layout');
  }
  for (const [index, block] of (message.content as Array<Record<string, unknown>>).entries()) {
    const part = parts[index];
    if (block.type === 'text' && part.type === 'text' && typeof part.text === 'string') block.text = part.text;
    else if (block.type === toolType && part.type === 'tool_call') {
      const { id, name, arguments: args } = part.tool_call;
      Object.assign(block, { id, name, arguments: parseArguments(args) });
    } else throw new Error('Invalid message content part');
  }
}

/** Write a tool_result part back into a single-text-block message. */
export function restoreResult(message: ProjectableMessage, parts: MessagePart[]): void {
  const blocks = message?.content as Array<Record<string, unknown>> | undefined;
  if (
    parts.length !== 1 ||
    parts[0]?.type !== 'tool_result' ||
    (message?.content as unknown[] | undefined)?.length !== 1 ||
    blocks?.[0]?.type !== 'text'
  ) {
    throw new Error('Invalid tool result layout');
  }
  const { tool_call_id, content } = (parts[0] as ToolResultPart).tool_result;
  message.toolCallId = tool_call_id;
  blocks![0]!.text = content;
}

/** Options of {@link messageRow}. */
export interface MessageRowOptions {
  codec: string;
  type: string;
  offset: number;
  payload: unknown;
  projection?: { parts: MessagePart[]; layout: string; rest: unknown };
  role: string;
  dialogue: boolean;
}

/** Build one message row, falling back to raw encoding when projection overflows. */
export function messageRow({
  codec,
  type,
  offset,
  payload,
  projection,
  role,
  dialogue,
}: MessageRowOptions): MessageRow {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid message position or codec');
  const projectedParts = projection
    ? [...projection.parts, ...dataParts({ layout: projection.layout, rest: projection.rest })]
    : undefined;
  const projected = projectedParts !== undefined && projectedParts.length <= PART_LIMIT;
  const parts: MessagePart[] = projected ? projectedParts : dataParts(payload);
  if (parts.length > PART_LIMIT) throw new Error('Runtime record exceeds message part limit');
  return {
    id: messageId(offset),
    role,
    parts,
    meta: JSON.stringify({
      harness: {
        codec,
        type,
        encoding: projected ? 'projected' : 'raw',
        visibility: role !== 'tool' && projected && dialogue ? 'dialogue' : 'runtime',
      },
    }),
    skip_extract: true,
  };
}

/**
 * The harness metadata of a Message row, or `undefined` when the row carries
 * none.
 *
 * @param row - one Message row
 */
export function harnessMeta(row: { meta?: unknown }): RowHarnessMeta | undefined {
  const meta = typeof row?.meta === 'string' ? JSON.parse(row.meta) : row?.meta;
  return meta !== null && typeof meta === 'object' ? (meta as { harness?: RowHarnessMeta }).harness : undefined;
}

/**
 * The error for a row this codec does not own.
 *
 * Only this codec writes `hmsg-<offset>` rows with a `dsh/v1` harness marker.
 * A row without that marker was appended by another writer — the memory
 * features push plain dialogue rows into the same cloud Session when both are
 * pointed at one Space — and its encoding is not compatible with the runtime
 * codec, so the read stops instead of decoding a row that was never a runtime
 * event.
 *
 * @returns the foreign-row error
 */
export function foreignRow(): Error {
  return new Error(
    'Invalid runtime message identity: the row does not carry the dsh/v1 harness metadata — ' +
      'another writer (for example the memory features) appends to the same cloud session id',
  );
}

/** One message row read back from the data plane. */
export interface ReadRowInput {
  seq: number;
  id?: string;
  parts?: unknown;
  meta?: unknown;
}

/** The decoded content of one message row. */
export interface ReadRowResult {
  seq: number;
  type: string;
  payload: unknown;
  projection?: { layout: string; parts: MessagePart[] };
}

/**
 * Validate one message row and split it into payload (raw) or payload plus
 * projection (projected). Throws on any identity or shape mismatch.
 *
 * @param row - one Message row
 * @param codec - the codec identifier this reader owns
 */
export function readMessageRow(row: ReadRowInput, codec: string): ReadRowResult {
  const metadata = harnessMeta(row);
  const seq = row.seq - 1;
  if (metadata?.codec !== codec) throw foreignRow();
  if (
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    row.id !== messageId(seq) ||
    !Array.isArray(row.parts)
  ) {
    throw new Error('Invalid runtime message identity');
  }
  const parts = row.parts as MessagePart[];
  const position = parts.findIndex((part) => part.type === 'data');
  if (
    position < 0 ||
    (metadata.encoding === 'raw' ? position !== 0 : metadata.encoding !== 'projected' || position === 0)
  ) {
    throw new Error('Invalid runtime message encoding');
  }
  const raw = parts
    .slice(position)
    .map((part) => {
      if (part.type !== 'data' || part.data?.kind !== 'custom' || typeof part.data.content !== 'string') {
        throw new Error('Invalid runtime message data part');
      }
      return part.data.content;
    })
    .join('');
  let data: { layout?: string; rest?: unknown };
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('Invalid runtime message data part');
  }
  if (metadata.encoding === 'raw') return { seq, type: metadata.type, payload: data };
  return {
    seq,
    type: metadata.type,
    payload: data.rest,
    projection: { layout: data.layout as string, parts: parts.slice(0, position) },
  };
}
