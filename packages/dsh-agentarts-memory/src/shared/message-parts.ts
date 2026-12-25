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
  /** Marks a tool row whose first part is the extraction copy. */
  extract?: 'tool-call' | 'tool-result';
}

/**
 * The platform identity a writer stamps on the Sessions it creates and on
 * every message row it reports: `actor_id` and `assistant_id` on the wire.
 * Empty fields are omitted; readers ignore the fields entirely — they are
 * platform attribution, never part of the event payload.
 */
export interface SessionIdentity {
  actorId?: string;
  assistantId?: string;
}

/** One message row as accepted by the AgentArts data plane. */
export interface MessageRow {
  id: string;
  role: string;
  parts: MessagePart[];
  meta: string;
  skip_extract: boolean;
  seq?: number;
  /** Platform identity of the writer; present only when configured. */
  actor_id?: string;
  assistant_id?: string;
}

/** A message whose content blocks may be projected into native parts. */
interface ProjectableMessage {
  content?: unknown;
  toolCallId?: string;
}

export const messageId = (offset: number): string => 'hmsg-' + offset;

// The extraction side reads text parts and serializes everything else when a
// row has none, so every skip_extract=false row must carry a controlled text
// part. Tool rows get a marked copy as their first part; its format is
// deterministic, and the read side recomputes exactly this for validation.
export const EXTRACT_TEXT_LIMIT = 8000;
const TRUNCATED_SUFFIX = '…[dsh:truncated]';
const EXTRACT_KINDS: Readonly<Record<string, 'tool-call' | 'tool-result'>> = {
  'tool/call': 'tool-call',
  'tool/result': 'tool-result',
};

const show = (value: unknown): string =>
  typeof value === 'string' ? value : value === undefined ? '?' : JSON.stringify(value);

interface ToolResultMessage {
  content?: Array<{ type?: string; text?: unknown }>;
}

function resultBody(message: ToolResultMessage | undefined): string {
  const texts = (Array.isArray(message?.content) ? message.content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string);
  return texts.length ? texts.join('\n') : '(no textual content)';
}

/**
 * The deterministic extraction text of one tool row: a marked header (call id
 * plus tool name, or the related call id) followed by the original arguments
 * or the result's textual body. NUL-stripped, well-formed, and truncated by
 * code points with a marker when it exceeds {@link EXTRACT_TEXT_LIMIT}.
 *
 * @param payload - the DSH event payload of the row
 * @param kind - which tool row kind the text is derived for
 */
export function deriveExtractText(
  payload: { data?: any },
  kind: 'tool-call' | 'tool-result',
): string {
  const data = payload?.data ?? {};
  const header =
    kind === 'tool-call'
      ? `[dsh:tool-call id=${show(data.callId)} name=${show(data.name)}]`
      : `[dsh:tool-result id=${show(data.message?.toolCallId)}]`;
  const body = kind === 'tool-call' ? show(data.arguments) : resultBody(data.message);
  const text = (header + '\n' + body).replaceAll('\0', '').toWellFormed();
  const units = [...text];
  if (units.length <= EXTRACT_TEXT_LIMIT) return text;
  return (
    units.slice(0, EXTRACT_TEXT_LIMIT - [...TRUNCATED_SUFFIX].length).join('') + TRUNCATED_SUFFIX
  );
}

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
  for (let start = 0; start < serialized.length;) {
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
    if (block.type === 'text' && part.type === 'text' && typeof part.text === 'string')
      block.text = part.text;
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
  /** True only for an ordinary append the instance's whitelist selected. */
  extractAllowed?: boolean;
  /** Platform identity stamped on the row, when the writer carries one. */
  identity?: SessionIdentity;
}

/** The DSH event payload surface extraction decisions read. */
interface ExtractablePayload {
  type?: string;
  surfaceOp?: string;
  data?: { source?: { kind?: string }; interrupted?: boolean; [key: string]: unknown };
}

/**
 * Whether a stored row may carry skip_extract=false: it must qualify again
 * today under the same rules the write side applied. Two row kinds qualify:
 * dialogue rows (projected, dialogue-visible, every native segment text) and
 * tool rows whose first part is exactly the recomputed extraction copy.
 *
 * @param row - one Message row
 * @param payload - the decoded DSH event payload of that row
 */
export function extractableRow(
  row: MessageRow & { seq?: number },
  payload: ExtractablePayload,
): boolean {
  const harness = harnessMeta(row);
  if (harness?.extract !== undefined) {
    if (
      (harness.extract !== 'tool-call' && harness.extract !== 'tool-result') ||
      harness.visibility !== 'runtime' ||
      row.role !== 'tool' ||
      payload.type !== (harness.extract === 'tool-call' ? 'tool/call' : 'tool/result')
    ) {
      return false;
    }
    const copy = row.parts[0];
    if (copy?.type !== 'text' || typeof copy.text !== 'string') return false;
    return copy.text === deriveExtractText(payload as { data?: any }, harness.extract);
  }
  if (harness?.encoding !== 'projected' || harness?.visibility !== 'dialogue') return false;
  const parts = row.parts.slice(
    0,
    row.parts.findIndex((part) => part.type === 'data'),
  );
  return (
    parts.length > 0 &&
    parts.every((part) => part.type === 'text') &&
    parts.some((part) => typeof part.text === 'string' && part.text.trim()) &&
    payload.surfaceOp === 'append' &&
    ((payload.type === 'user/message' && payload.data?.source?.kind === 'user') ||
      (payload.type === 'assistant/message' && !payload.data?.interrupted))
  );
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
  extractAllowed = false,
  identity,
}: MessageRowOptions): MessageRow {
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error('Invalid message position or codec');
  const native = projection
    ? [...projection.parts, ...dataParts({ layout: projection.layout, rest: projection.rest })]
    : undefined;
  const projected = native !== undefined && native.length <= PART_LIMIT;
  // An append allowed by extract.types may carry a marked extraction copy as
  // the first part: dialogue rows already own their native text, tool rows
  // need one so the extraction side never serializes the data parts.
  const event = payload as { type?: string };
  const kind =
    extractAllowed && typeof event.type === 'string' ? EXTRACT_KINDS[event.type] : undefined;
  const copy =
    kind !== undefined
      ? { type: 'text' as const, text: deriveExtractText(payload as { data?: any }, kind) }
      : undefined;
  let parts: MessagePart[];
  if (projected) {
    parts = copy && native!.length < PART_LIMIT ? [copy, ...native!] : native!;
  } else {
    const raw = dataParts(payload);
    parts = copy && raw.length < PART_LIMIT ? [copy, ...raw] : raw;
  }
  if (parts.length > PART_LIMIT) throw new Error('Runtime record exceeds message part limit');
  const marked = kind !== undefined && parts[0] === copy;
  const visible = role !== 'tool' && projected && dialogue;
  const drops =
    marked ||
    (extractAllowed && visible && projection!.parts.every((part) => part.type === 'text'));
  return {
    id: messageId(offset),
    role,
    parts,
    meta: JSON.stringify({
      harness: {
        codec,
        type,
        encoding: projected ? ('projected' as const) : ('raw' as const),
        visibility: visible ? ('dialogue' as const) : ('runtime' as const),
        ...(marked && { extract: kind }),
      },
    }),
    skip_extract: !drops,
    ...(identity?.actorId ? { actor_id: identity.actorId } : {}),
    ...(identity?.assistantId ? { assistant_id: identity.assistantId } : {}),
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
  return meta !== null && typeof meta === 'object'
    ? (meta as { harness?: RowHarnessMeta }).harness
    : undefined;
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
  const extract = metadata.extract;
  if (extract !== undefined && extract !== 'tool-call' && extract !== 'tool-result') {
    throw new Error('Invalid runtime message extraction part');
  }
  const parts = row.parts as MessagePart[];
  // A marked row opens with its extraction copy: raw rows then start their
  // data segments at position 1, projected rows keep at least one native
  // segment before the data tail.
  const position = parts.findIndex((part) => part.type === 'data');
  const rawAt = extract !== undefined ? 1 : 0;
  if (
    position < 0 ||
    (metadata.encoding === 'raw'
      ? position !== rawAt
      : metadata.encoding !== 'projected' ||
        position === 0 ||
        (extract !== undefined && position === 1))
  ) {
    throw new Error('Invalid runtime message encoding');
  }
  if (extract !== undefined && (parts[0]?.type !== 'text' || typeof parts[0].text !== 'string')) {
    throw new Error('Invalid runtime message extraction part');
  }
  const first = extract !== undefined ? 1 : 0;
  const raw = parts
    .slice(position)
    .map((part) => {
      if (
        part.type !== 'data' ||
        part.data?.kind !== 'custom' ||
        typeof part.data.content !== 'string'
      ) {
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
    projection: { layout: data.layout as string, parts: parts.slice(first, position) },
  };
}
