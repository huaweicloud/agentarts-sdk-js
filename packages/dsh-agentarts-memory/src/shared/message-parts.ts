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
  /**
   * Legacy dsh/v1 marker: rows written before native tool projection carry a
   * derived text copy as their first part. Readers validate such rows against
   * the marker; new writes never emit it.
   */
  extract?: 'tool-call' | 'tool-result';
}

/**
 * The platform identity a writer stamps on the Sessions it creates and on
 * every message row it reports: `actor_id` and `assistant_id` on the wire.
 * Empty fields are omitted. The journal checks ownership before replay;
 * the codec keeps platform attribution outside the event payload.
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

interface EventMapping {
  role: 'user' | 'assistant' | 'tool' | 'system';
  layout?: string;
}

const eventMappings = new Map<string, EventMapping>([
  ['user/message', { role: 'user', layout: 'dsh.user.content' }],
  ['assistant/message', { role: 'assistant', layout: 'dsh.message.content' }],
  ['tool/call', { role: 'tool', layout: 'dsh.tool.call' }],
  ['tool/result', { role: 'tool', layout: 'dsh.tool.result' }],
]);

export const DIALOGUE_EXTRACT_TYPES = ['user/message', 'assistant/message'] as const;
export const EXTRACT_EVENT_TYPES = Object.freeze([...eventMappings.keys()]);

export function eventMapping(type: string): EventMapping {
  return eventMappings.get(type) ?? { role: 'system' };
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

function toolIdFits(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

/** Serialize tool-call arguments for a projected part, if they fit. */
export function toolPart(id: unknown, name: unknown, args: unknown): ToolCallPart | undefined {
  return toolIdFits(id) && toolIdFits(name) && textFits(args)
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
    !toolIdFits(id)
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
  payload: ExtractablePayload;
  projection?: { parts: MessagePart[]; layout: string; rest: unknown };
  /** True only for an ordinary append the instance's whitelist selected. */
  extractAllowed?: boolean;
  /** Platform identity stamped on the row, when the writer carries one. */
  identity?: SessionIdentity;
}

/** The DSH event payload surface extraction decisions read. */
interface ExtractablePayload {
  type: string;
  surfaceOp?: string;
  data?: { source?: { kind?: string }; interrupted?: boolean; [key: string]: unknown };
}

function isDialogue(payload: ExtractablePayload, parts: MessagePart[]): boolean {
  if (
    payload.surfaceOp !== 'append' ||
    !parts.some((part) => part.type === 'text' && part.text.trim())
  )
    return false;
  const { role } = eventMapping(payload.type);
  return (
    (role === 'user' && payload.data?.source?.kind === 'user') ||
    (role === 'assistant' && !payload.data?.interrupted)
  );
}

// Legacy dsh/v1 rows opened with a derived extraction copy instead of a
// native tool part. Its format is frozen: readers re-derive exactly this to
// validate stored rows (拒绝有损或篡改); no writer produces it anymore.
const LEGACY_EXTRACT_LIMIT = 8000;
const TRUNCATED_SUFFIX = '…[dsh:truncated]';

const show = (value: unknown): string =>
  typeof value === 'string' ? value : value === undefined ? '?' : JSON.stringify(value);

function legacyResultBody(message: unknown): string {
  const blocks = (message as { content?: Array<{ type?: string; text?: unknown }> } | undefined)
    ?.content;
  const texts = (Array.isArray(blocks) ? blocks : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string);
  return texts.length ? texts.join('\n') : '(no textual content)';
}

/** The frozen extraction-copy text of a legacy marked tool row. */
function legacyExtractText(payload: ExtractablePayload, kind: 'tool-call' | 'tool-result'): string {
  const data = payload?.data ?? {};
  const header =
    kind === 'tool-call'
      ? `[dsh:tool-call id=${show(data.callId)} name=${show(data.name)}]`
      : `[dsh:tool-result id=${show((data.message as { toolCallId?: unknown })?.toolCallId)}]`;
  const body = kind === 'tool-call' ? show(data.arguments) : legacyResultBody(data.message);
  const text = (header + '\n' + body).replaceAll('\0', '').toWellFormed();
  const units = [...text];
  if (units.length <= LEGACY_EXTRACT_LIMIT) return text;
  return (
    units.slice(0, LEGACY_EXTRACT_LIMIT - [...TRUNCATED_SUFFIX].length).join('') + TRUNCATED_SUFFIX
  );
}

/** The legacy marker kind a payload's event type demands, if any. */
function legacyExtractKind(payload: ExtractablePayload): 'tool-call' | 'tool-result' | undefined {
  if (payload.type === 'tool/call') return 'tool-call';
  if (payload.type === 'tool/result') return 'tool-result';
}

function extractableProjection(
  payload: ExtractablePayload,
  parts: MessagePart[],
  visibility: RowHarnessMeta['visibility'],
): boolean {
  if (visibility === 'dialogue') {
    return (
      parts.every((part) => part.type === 'text' && textFits(part.text)) &&
      isDialogue(payload, parts)
    );
  }
  if (visibility !== 'runtime' || parts.length !== 1) return false;
  const [part] = parts;
  if (payload.type === 'tool/call' && part?.type === 'tool_call') {
    const call = part.tool_call;
    return toolIdFits(call?.id) && toolIdFits(call?.name) && textFits(call?.arguments);
  }
  if (payload.type === 'tool/result' && part?.type === 'tool_result') {
    const result = part.tool_result;
    return toolIdFits(result?.tool_call_id) && textFits(result?.content);
  }
  return false;
}

/** Validate extraction eligibility without consulting current deployment switches. */
export function extractableRow(
  row: MessageRow & { seq?: number },
  payload: ExtractablePayload,
): boolean {
  const harness = harnessMeta(row);
  if (row.role !== eventMapping(payload.type).role) return false;
  // Legacy marked rows qualify only through their frozen copy re-derivation.
  if (harness?.extract !== undefined) {
    const copy = row.parts[0];
    return (
      harness.extract === legacyExtractKind(payload) &&
      harness.visibility === 'runtime' &&
      copy?.type === 'text' &&
      copy.text === legacyExtractText(payload, harness.extract)
    );
  }
  if (harness?.encoding !== 'projected') return false;
  const end = row.parts.findIndex((part) => part.type === 'data');
  return end > 0 && extractableProjection(payload, row.parts.slice(0, end), harness.visibility);
}

/** Build one message row, falling back to raw encoding when projection overflows. */
export function messageRow({
  codec,
  type,
  offset,
  payload,
  projection,
  extractAllowed = false,
  identity,
}: MessageRowOptions): MessageRow {
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error('Invalid message position or codec');
  const candidate = projection && {
    native: projection.parts,
    parts: [
      ...projection.parts,
      ...dataParts({ layout: projection.layout, rest: projection.rest }),
    ],
  };
  const projected = candidate && candidate.parts.length <= PART_LIMIT ? candidate : undefined;
  const parts = projected?.parts ?? dataParts(payload);
  if (parts.length > PART_LIMIT) throw new Error('Runtime record exceeds message part limit');
  const visibility = projected && isDialogue(payload, projected.native) ? 'dialogue' : 'runtime';
  const extract =
    projected && extractAllowed && extractableProjection(payload, projected.native, visibility);
  return {
    id: messageId(offset),
    role: eventMapping(type).role,
    parts,
    meta: JSON.stringify({
      harness: {
        codec,
        type,
        encoding: projected ? ('projected' as const) : ('raw' as const),
        visibility,
      },
    }),
    skip_extract: !extract,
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
 * A row without that marker belongs to another writer.
 *
 * @returns the foreign-row error
 */
export function foreignRow(): Error {
  return new Error(
    'Invalid runtime message identity: the row does not carry the dsh/v1 harness metadata — ' +
      'another writer appends to the same cloud session id',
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
  // A legacy marked row opens with its extraction copy: raw rows then start
  // their data segments at position 1, projected rows keep at least one
  // native segment between the copy and the data tail.
  const position = parts.findIndex((part) => part.type === 'data');
  const first = extract !== undefined ? 1 : 0;
  if (
    position < 0 ||
    (metadata.encoding === 'raw'
      ? position !== first
      : metadata.encoding !== 'projected' || position <= first)
  ) {
    throw new Error('Invalid runtime message encoding');
  }
  if (extract !== undefined && (parts[0]?.type !== 'text' || typeof parts[0].text !== 'string')) {
    throw new Error('Invalid runtime message extraction part');
  }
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
