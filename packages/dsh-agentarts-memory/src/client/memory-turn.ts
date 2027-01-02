/**
 * Client projection of the AgentArts memory references a conversation
 * actually showed the model (RFC 0001 durable refs): the injected recall
 * `user/message` (`source.kind === 'agentarts-memory'`, `form === 'recall'`)
 * and the `huawei_memory_search` `tool/result` (`meta.agentartsMemory.memories`)
 * become immutable `PresentedMemory` rows.
 *
 * The Definition publishes hidden Chat Nodes (ui-plan's pattern), which the
 * target's turn-kind registry still indexes, so a turn-scoped slot reads them
 * through `snapshot.nodes.turnDataSource(turn, MEMORY_REFERENCE_KIND)`. A
 * recall message claims the Chat target exclusively only when every supplied
 * reference projects — a legacy or partly malformed message keeps its generic
 * row, and its valid references still reach the footer through the hidden
 * Node. Tool results never claim: the normal Tool row stays. Content comes
 * only from the event's own text blocks; a reference participates only with a
 * validated integer range inside a text block and a provable body — the
 * recorded `presentation.contentOffset`, or the anchored plugin-owned headers
 * `- [score] (strategy) ` / `- (strategy) ` stripped from the exact indexed
 * fragment (older builds). Locations are engine-resolved; `user/message`
 * carries no turn payload. Each Context freezes its rows once in `start` and
 * `buildViewNode` reuses that identity; no global caches. Structural types
 * only: no runtime `@deepseek-ai` imports in the client half.
 *
 * @module dsh-agentarts-memory/client/memory-turn
 */

import { normalizedContent } from '../shared/memory-content.js';
import type { PresentedMemory } from '../shared/memory-presentation.js';

/** Chat renderer kind (and Definition kind) of one projected reference set. */
export const MEMORY_REFERENCE_KIND = 'agentarts-memory-references';

/** One durable event this projection consumes (structural subset). */
export interface MemoryTurnEvent {
  readonly type: string;
  readonly seq: number;
  readonly time: number;
  readonly surfaceOp?: unknown;
  readonly data?: unknown;
}

/** Engine-resolved placement of one matched event (structural subset). */
export interface MemoryTurnLocation {
  readonly kind: 'session' | 'turn' | 'step' | 'unresolved';
}

/** A matched event with its lifecycle role and resolved Location. */
export interface MemoryTurnMatch {
  readonly event: MemoryTurnEvent;
  readonly role: 'start' | 'update';
  readonly location: MemoryTurnLocation;
}

/** Accumulated Context state: the anchor and the immutable projected rows. */
export interface MemoryTurnState {
  readonly anchorSeq: number;
  readonly memories: readonly PresentedMemory[];
}

/** Assembled Context evidence (structural subset of what the engine passes). */
export interface MemoryTurnContext {
  readonly key: string;
  readonly kind: string;
  readonly id: string;
  readonly matches: readonly MemoryTurnMatch[];
  readonly start?: MemoryTurnMatch;
  readonly state?: MemoryTurnState;
}

/** The identity claim a match returns for one projectable event. */
export interface MemoryTurnClaim {
  readonly id: string;
  readonly role: 'start';
  /** Set only for a recall message whose every reference projects. */
  readonly exclusive?: true;
}

/** The hidden Chat Node this Definition publishes (structural subset). */
export interface MemoryTurnViewNode {
  readonly key: string;
  readonly kind: typeof MEMORY_REFERENCE_KIND;
  readonly id: string;
  readonly target: 'chat';
  readonly anchorSeq: number;
  readonly location: MemoryTurnLocation;
  /** Always hidden: a data channel for the turn-scoped presentation, never a row. */
  readonly visibility: 'hidden';
  readonly data: readonly PresentedMemory[];
}

/** Structural subset of DSH's `ConversationNodeDefinition` for this Definition. */
export interface MemoryTurnDefinition {
  readonly kind: typeof MEMORY_REFERENCE_KIND;
  readonly target: 'chat';
  /** Indexed table form: the engine routes only these event types to it. */
  readonly match: Readonly<
    Record<'user/message' | 'tool/result', (event: MemoryTurnEvent) => MemoryTurnClaim | null>
  >;
  start(
    context: MemoryTurnContext,
    match: MemoryTurnMatch & { readonly role: 'start' },
  ): MemoryTurnState;
  update(
    context: MemoryTurnContext & { readonly state: MemoryTurnState },
    match: MemoryTurnMatch,
  ): MemoryTurnState;
  buildViewNode?(context: MemoryTurnContext): MemoryTurnViewNode | null;
}

const EMPTY_MEMORIES: readonly PresentedMemory[] = Object.freeze([]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function position(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The strategy tag, with the broad fallback for unknown or absent values. */
function strategyOf(value: unknown): string {
  return typeof value === 'string' && value.trim() !== '' ? value : 'memory';
}

function epochMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * The rendered headers this plugin itself writes (the server's `renderMemory`).
 * Anchored and exact, capturing the strategy tag; foreign text is never stripped.
 */
const SCORED_HEADER = /^- \[\d+(?:\.\d+)?\] \(([^()]*)\) /;
const PLAIN_HEADER = /^- \(([^()]*)\) /;

/** The memory body plus presentation metadata read out of one fragment. */
interface FragmentBody {
  readonly content: string;
  readonly strategyType: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
}

/**
 * Read the memory body of one already-sliced fragment: the recorded
 * `presentation.contentOffset` while it lands inside the fragment and points
 * at a non-blank body, else the anchored header strip (older builds). When
 * neither proves the body, the reference is not projectable.
 */
function fragmentBody(ref: Record<string, unknown>, fragment: string): FragmentBody | null {
  const presentation = ref.presentation;
  if (isRecord(presentation)) {
    const offset = position(presentation.contentOffset);
    if (offset !== undefined && offset <= fragment.length) {
      const content = fragment.slice(offset);
      if (content.trim() !== '') {
        const createdAt = epochMs(presentation.createdAt);
        const updatedAt = epochMs(presentation.updatedAt);
        return {
          content,
          strategyType: strategyOf(presentation.strategyType),
          ...(createdAt !== undefined && { createdAt }),
          ...(updatedAt !== undefined && { updatedAt }),
        };
      }
    }
  }
  const header = SCORED_HEADER.exec(fragment) ?? PLAIN_HEADER.exec(fragment);
  if (header === null) return null;
  const content = fragment.slice(header[0].length);
  return content.trim() === '' ? null : { content, strategyType: strategyOf(header[1]) };
}

/**
 * The identity of one projected row: record identity (id, else the persisted
 * content digest, else the normalized extracted body), version, and a content
 * fingerprint. Version and fingerprint both participate, so the same record at
 * two versions stays two rows and changed content never collapses. JSON-encoded
 * so no id, version, or digest can forge a separator and alias another key.
 */
function memoryKeyOf(ref: Record<string, unknown>, body: FragmentBody): string {
  const id = typeof ref.id === 'string' ? ref.id : '';
  const digest = typeof ref.contentDigest === 'string' ? ref.contentDigest : '';
  const fingerprint = digest !== '' ? digest : normalizedContent(body.content);
  const identity = id !== '' ? 'id:' + id : 'text:' + digest;
  const version = typeof ref.version === 'string' ? ref.version : '';
  return JSON.stringify([identity, version, fingerprint]);
}

/** Project one reference against the event's own content blocks. */
function projectRef(ref: unknown, blocks: readonly unknown[]): PresentedMemory | null {
  if (!isRecord(ref)) return null;
  const index = position(ref.block);
  const block = index === undefined ? undefined : blocks[index];
  if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') return null;
  const start = position(ref.start);
  const end = position(ref.end);
  if (start === undefined || end === undefined || start >= end || end > block.text.length) {
    return null;
  }
  const body = fragmentBody(ref, block.text.slice(start, end));
  if (body === null) return null;
  return Object.freeze({
    key: memoryKeyOf(ref, body),
    content: body.content,
    strategyType: body.strategyType,
    ...(body.createdAt !== undefined && { createdAt: body.createdAt }),
    ...(body.updatedAt !== undefined && { updatedAt: body.updatedAt }),
  });
}

/**
 * Project a reference list entry by entry, ignoring malformed entries. A
 * non-empty refs array none of whose entries projects leaves the event
 * unclaimed (its generic row keeps rendering).
 */
function projectMemories(refs: unknown, blocks: unknown): readonly PresentedMemory[] {
  if (!Array.isArray(refs) || !Array.isArray(blocks) || refs.length === 0) return EMPTY_MEMORIES;
  const presented: PresentedMemory[] = [];
  for (const ref of refs) {
    const memory = projectRef(ref, blocks);
    if (memory !== null) presented.push(memory);
  }
  return presented.length === 0 ? EMPTY_MEMORIES : Object.freeze(presented);
}

/** Where one durable event's references live, plus the claim prefix it earns. */
interface MemoryTurnSource {
  readonly prefix: 'user' | 'tool';
  readonly id: string;
  readonly refs: unknown;
  readonly blocks: unknown;
}

/** The reference source of one durable event, when it carries ours at all. */
function refsOf(event: MemoryTurnEvent): MemoryTurnSource | null {
  if (event.type === 'user/message') {
    const data = event.data;
    if (!isRecord(data) || typeof data.id !== 'string' || data.id === '') return null;
    const source = data.source;
    if (!isRecord(source) || source.kind !== 'agentarts-memory' || source.form !== 'recall') {
      return null;
    }
    return { prefix: 'user', id: data.id, refs: source.memories, blocks: data.content };
  }
  if (event.type === 'tool/result') {
    const data = event.data;
    if (!isRecord(data)) return null;
    const message = data.message;
    if (!isRecord(message) || message.isError === true) return null;
    const source = message.source;
    const callId = isRecord(source) ? source.callId : undefined;
    if (typeof callId !== 'string' || callId === '') return null;
    const meta = data.meta;
    const marker = isRecord(meta) ? meta.agentartsMemory : undefined;
    const refs = isRecord(marker) ? marker.memories : undefined;
    return { prefix: 'tool', id: callId, refs, blocks: message.content };
  }
  return null;
}

/** Every supplied ref projects: the claim can safely replace the generic row. */
function everyRefProjects(source: MemoryTurnSource): boolean {
  return (
    Array.isArray(source.refs) &&
    source.refs.length > 0 &&
    projectMemories(source.refs, source.blocks).length === source.refs.length
  );
}

/**
 * The claim one event earns: append-origin surface events only (a replacement
 * copy is model-only, not transcript material). A recall message claims
 * exclusively exactly when every supplied ref projects; with some malformed it
 * still claims, so its valid refs reach the footer while the generic row keeps
 * rendering. Tool results never claim exclusively — the Tool row stays.
 */
function claimOf(event: MemoryTurnEvent): MemoryTurnClaim | null {
  if (event.surfaceOp !== 'append') return null;
  const source = refsOf(event);
  if (source === null || projectMemories(source.refs, source.blocks).length === 0) return null;
  const exclusive = source.prefix === 'user' && everyRefProjects(source);
  return {
    // Prefixed so a coincident message id and call id can never merge Contexts.
    id: source.prefix + ':' + source.id,
    role: 'start',
    ...(exclusive && { exclusive: true as const }),
  };
}

/** The recall-message entry of the Definition's indexed match table. */
function claimRecall(event: MemoryTurnEvent): MemoryTurnClaim | null {
  return event.type === 'user/message' ? claimOf(event) : null;
}

/** The tool-result entry of the Definition's indexed match table. */
function claimTool(event: MemoryTurnEvent): MemoryTurnClaim | null {
  return event.type === 'tool/result' ? claimOf(event) : null;
}

/**
 * Merge the projected groups of one Turn into a single stable list: every
 * group's rows in order, each memory's first appearance, one row per
 * identity, version, and content.
 *
 * @param groups - the data arrays of one Turn's hidden reference Nodes (for
 * example the current `turnDataSource(turn, MEMORY_REFERENCE_KIND)` values)
 * @returns the frozen merged rows; empty when the Turn projected none
 */
export function mergeTurnMemories(
  groups: readonly (readonly PresentedMemory[] | undefined)[],
): readonly PresentedMemory[] {
  const merged: PresentedMemory[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    if (group === undefined) continue;
    for (const memory of group) {
      if (seen.has(memory.key)) continue;
      seen.add(memory.key);
      merged.push(memory);
    }
  }
  return merged.length === 0 ? EMPTY_MEMORIES : Object.freeze(merged);
}

/**
 * Hidden-Node Chat Definition publishing one Turn's projected memory
 * references. One Context per projectable event, keyed by the prefixed wire
 * id; `start` freezes the rows once and `buildViewNode` reuses that identity.
 */
export const memoryTurnDefinition: MemoryTurnDefinition = {
  kind: MEMORY_REFERENCE_KIND,
  target: 'chat',
  match: {
    'user/message': claimRecall,
    'tool/result': claimTool,
  },
  start: (_context, match) => {
    const event = match.event;
    if (event.type !== 'user/message' && event.type !== 'tool/result') {
      throw new Error(MEMORY_REFERENCE_KIND + ' start requires user/message or tool/result');
    }
    // Pure re-projection of the same immutable event `match` accepted; the
    // state owns the result, so assembly never recomputes it.
    const source = refsOf(event);
    return {
      anchorSeq: event.seq,
      memories: source === null ? EMPTY_MEMORIES : projectMemories(source.refs, source.blocks),
    };
  },
  update: (context) => context.state,
  buildViewNode: (context) => {
    const state = context.state;
    if (state === undefined || state.memories.length === 0) return null;
    return {
      key: context.key,
      kind: MEMORY_REFERENCE_KIND,
      id: context.id,
      target: 'chat',
      anchorSeq: state.anchorSeq,
      // The engine-resolved Location of the matched event — the turn the
      // turn-kind registry indexes this Node under. Never a payload turn.
      location: context.start?.location ?? { kind: 'unresolved' },
      visibility: 'hidden',
      data: state.memories,
    };
  },
};
