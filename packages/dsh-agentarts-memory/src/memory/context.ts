/** Session-local, reconstructible view of AgentArts memories still visible to the model. */
import { createHash } from 'node:crypto';
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session';
import { normalizedContent, type MemoryHit } from './search-shape.js';

/**
 * A positioned reference to one rendered memory fragment (RFC 0001). The
 * digest covers the *complete* rendered fragment — a multi-line body included
 * — and `block`/`start`/`end` locate it inside the message text, so the
 * verifier recomputes the digest over exactly the range the model still sees.
 * Positions are JavaScript string indices, half-open `[start, end)`.
 */
export interface MemoryRef {
  id: string;
  version: string;
  digest: string;
  contentDigest?: string;
  /** Index of the text block within the message content. */
  block: number;
  /** Start offset within that block's text. */
  start: number;
  /** End offset within that block's text. */
  end: number;
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('base64');
}

/**
 * Render one hit as a list fragment. Multi-line bodies render as multi-line
 * fragments; the score prefix is omitted for scoreless views (preferences).
 */
export function renderMemory(hit: MemoryHit, withScore = true): string {
  const tag = `(${hit.strategyType || 'memory'})`;
  return withScore
    ? `- [${(hit.score ?? 0).toFixed(2)}] ${tag} ${hit.content}`
    : `- ${tag} ${hit.content}`;
}

/** The reference for one exact rendered fragment placed at `start` of block `block`. */
function refFor(hit: MemoryHit, rendered: string, block: number, start: number): MemoryRef {
  return {
    id: hit.id,
    version: hit.version ?? '',
    digest: digest(rendered),
    block,
    start,
    end: start + rendered.length,
    ...(!hit.id && { contentDigest: digest(normalizedContent(hit.content)) }),
  };
}

/** The reference for a fragment rendered by {@link renderMemory} at `start` of text block `block`. */
export function memoryRef(
  hit: MemoryHit,
  block: number,
  start: number,
  withScore = true,
): MemoryRef {
  return refFor(hit, renderMemory(hit, withScore), block, start);
}

/** One rendered fragment plus the hit it was rendered from. */
export interface PositionedFragment {
  text: string;
  hit: MemoryHit;
}

/** The positioned render shared by every producer of memory text. */
export interface PositionedRender {
  text: string;
  refs: MemoryRef[];
}

/**
 * Assemble an optional header line plus fragments into one text block,
 * computing each fragment's position in the result. Plugin-generated headers
 * and hit counts are never part of a fragment, so they cannot affect dedup
 * boundaries.
 *
 * @param header - the first line (marker / guidance), excluded from refs; empty for none
 * @param fragments - rendered fragments in order
 */
export function renderFragments(header: string, fragments: PositionedFragment[]): PositionedRender {
  const refs: MemoryRef[] = [];
  let offset = header.length > 0 ? header.length + 1 : 0;
  for (const fragment of fragments) {
    refs.push(refFor(fragment.hit, fragment.text, 0, offset));
    offset += fragment.text.length + 1;
  }
  const lines = header ? [header, ...fragments.map((f) => f.text)] : fragments.map((f) => f.text);
  return { text: lines.join('\n'), refs };
}

/** Shift every ref of a render by a prefix length, for embedding below other text. */
export function offsetRefs(refs: readonly MemoryRef[], offset: number): MemoryRef[] {
  return refs.map((ref) => ({ ...ref, start: ref.start + offset, end: ref.end + offset }));
}

function hitKey(hit: MemoryHit): string {
  return hit.id ? 'id:' + hit.id : 'text:' + digest(normalizedContent(hit.content));
}

/** The lookup key of a ref — same space as {@link hitKey}. */
function refKey(ref: MemoryRef): string {
  return ref.id ? 'id:' + ref.id : 'text:' + ref.contentDigest!;
}

function positioned(ref: unknown): ref is MemoryRef {
  const candidate = ref as MemoryRef;
  return (
    typeof candidate?.block === 'number' &&
    Number.isSafeInteger(candidate.block) &&
    candidate.block >= 0 &&
    typeof candidate.start === 'number' &&
    Number.isSafeInteger(candidate.start) &&
    typeof candidate.end === 'number' &&
    Number.isSafeInteger(candidate.end)
  );
}

/**
 * Verify the refs an event claims against the message the session currently
 * projects for it (RFC 0001). A ref participates only when its range lies
 * inside a text block, does not overlap a kept ref, and the digest of the
 * current slice equals the recorded digest — so a forged list prefix inside a
 * body cannot move a boundary, and a truncated or rewritten message frees the
 * memory for recall again. Refs without positions (older builds) verify
 * against nothing and never suppress a hit.
 */
function visibleRefs(session: Session, event: SessionEvent): MemoryRef[] {
  let refs: unknown;
  if (event.type === 'user/message') {
    const source = event.data.source;
    if (source?.kind === 'agentarts-memory' && source.form === 'recall') refs = source.memories;
  } else if (event.type === 'tool/result') {
    const meta = event.data.meta as { agentartsMemory?: { memories?: unknown } } | undefined;
    refs = meta?.agentartsMemory?.memories;
  }
  if (!Array.isArray(refs) || !refs.length) return [];
  const message = session.deriveEventMessage(event);
  if (!message || (message.role === 'tool' && message.isError)) return [];
  const kept: MemoryRef[] = [];
  const ranges: Array<{ block: number; start: number; end: number }> = [];
  for (const ref of refs) {
    if (
      !positioned(ref) ||
      typeof ref?.id !== 'string' ||
      typeof ref.version !== 'string' ||
      (!ref.id && typeof ref.contentDigest !== 'string')
    )
      continue;
    const block = (message.content as unknown[] | undefined)?.[ref.block] as
      { type?: string; text?: unknown } | undefined;
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    if (ref.start < 0 || ref.start >= ref.end || ref.end > block.text.length) continue;
    if (digest(block.text.slice(ref.start, ref.end)) !== ref.digest) continue;
    if (
      ranges.some(
        ({ block: b, start, end }) => b === ref.block && ref.start < end && start < ref.end,
      )
    )
      continue;
    ranges.push({ block: ref.block, start: ref.start, end: ref.end });
    kept.push(ref);
  }
  return kept;
}

// Bound temporary range snapshots, including after many turns without searches.
const READ_LIMIT = 1024;
const MAX_NODE_GAP = 32;

/** Older 0.2.2 hosts expose only the synchronous range reader. */
export async function read(session: Session, start: number, end: number) {
  const from = SessionLogOffset(start);
  const to = SessionLogOffset(end);
  return typeof session.readEvents === 'function'
    ? session.readEvents(from, to)
    : session.snapshotEvents(from, to);
}

class SessionIndex {
  private cursor = -1;
  private generation = 0;
  private replacements = 0;
  private syncing?: Promise<void>;
  private readonly bySeq = new Map<number, string[]>();
  private readonly byId = new Map<string, Map<number, string>>();

  private remove(seq: number): void {
    for (const key of this.bySeq.get(seq) ?? []) {
      const versions = this.byId.get(key);
      versions?.delete(seq);
      if (!versions?.size) this.byId.delete(key);
    }
    this.bySeq.delete(seq);
  }

  private add(session: Session, event: SessionEvent): void {
    const refs = visibleRefs(session, event);
    if (!refs.length) return;
    const keys = refs.map(refKey);
    this.bySeq.set(event.seq, keys);
    for (const [i, key] of keys.entries()) {
      const versions = this.byId.get(key) ?? new Map<number, string>();
      versions.set(event.seq, refs[i].version);
      this.byId.set(key, versions);
    }
  }

  /** Surface order can differ from log order. Skip large gaps left by compaction. */
  private async rebuild(session: Session): Promise<void> {
    this.bySeq.clear();
    this.byId.clear();
    const nodes = session.surface.nodes.slice();
    for (let i = 0; i < nodes.length;) {
      const start = nodes[i];
      let j = i + 1;
      while (
        j < nodes.length &&
        nodes[j] > nodes[j - 1] &&
        nodes[j] - nodes[j - 1] <= MAX_NODE_GAP &&
        nodes[j] - start < READ_LIMIT
      )
        j++;
      const events = await read(session, start, nodes[j - 1] + 1);
      for (; i < j; i++) this.add(session, events[nodes[i] - start]);
    }
  }

  private async update(session: Session): Promise<void> {
    const end = session.seq;
    const { contentGeneration, replaceGeneration } = session.surface;
    // Each replace increments both counters. A projection can edit arbitrary
    // existing messages without replacing their nodes, so replay the surface.
    let rebuild =
      this.cursor < 0 ||
      end < this.cursor ||
      (end - this.cursor > READ_LIMIT && end - this.cursor > session.surface.nodes.length) ||
      contentGeneration - this.generation !== replaceGeneration - this.replacements;
    for (let start = this.cursor; !rebuild && start < end; start += READ_LIMIT) {
      const delta = await read(session, start, Math.min(end, start + READ_LIMIT));
      for (const event of delta) {
        const op = event.surfaceOp;
        if (!op) continue;
        if (op !== 'append') {
          if (op.startSeq !== op.endSeq) {
            rebuild = true;
            break;
          }
          this.remove(op.startSeq);
        }
        this.add(session, event);
      }
    }
    if (rebuild) {
      // A range replacement may have been discovered after an awaited read.
      // Rebuild against one current surface and its matching log position.
      if (session.seq !== end) {
        this.cursor = -1;
        return;
      }
      await this.rebuild(session);
    }
    this.cursor = end;
    this.generation = contentGeneration;
    this.replacements = replaceGeneration;
  }

  /** Whether any of the keys is currently visible (after a sync). */
  has(keys: readonly string[]): boolean {
    return keys.some((key) => this.byId.has(key));
  }

  /** Share one reader and catch up with commits made while a range read awaited. */
  async filter(session: Session, hits: Map<string, MemoryHit>): Promise<MemoryHit[]> {
    await this.sync(session);
    const fresh: MemoryHit[] = [];
    candidates: for (const [key, hit] of hits) {
      for (const version of this.byId.get(key)?.values() ?? []) {
        if (version >= (hit.version ?? '')) continue candidates;
      }
      fresh.push(hit);
    }
    return fresh;
  }

  /** Sync against the current surface without selecting anything. */
  async sync(session: Session): Promise<void> {
    while (this.syncing || this.cursor !== session.seq) {
      this.syncing ??= this.update(session)
        .catch((error) => {
          this.cursor = -1;
          throw error;
        })
        .finally(() => {
          this.syncing = undefined;
        });
      await this.syncing;
    }
  }
}

/** Shared by auto and tool search. Only committed, model-visible events count. */
export class RecallContext {
  private readonly sessions = new WeakMap<Session, SessionIndex>();

  async select(session: Session | undefined, hits: MemoryHit[]) {
    const unique = new Map<string, MemoryHit>();
    for (const hit of hits) {
      const key = hitKey(hit);
      const prior = unique.get(key);
      if (
        !prior ||
        (hit.version ?? '') > (prior.version ?? '') ||
        (hit.version === prior.version && hit.score > prior.score)
      )
        unique.set(key, hit);
    }
    if (!session?.surface || !unique.size)
      return { total: unique.size, fresh: [...unique.values()] };
    return { total: unique.size, fresh: await this.index(session).filter(session, unique) };
  }

  /**
   * Whether any of the given ref keys is still visible in the session — the
   * preference re-check signal (RFC 0005): compaction removing the preference
   * message must trigger a reload on the next valid input.
   */
  async seen(session: Session | undefined, refs: readonly MemoryRef[]): Promise<boolean> {
    if (!session?.surface || !refs.length) return false;
    const index = this.index(session);
    await index.sync(session);
    return index.has(refs.map(refKey));
  }

  private index(session: Session): SessionIndex {
    let index = this.sessions.get(session);
    if (!index) {
      index = new SessionIndex();
      this.sessions.set(session, index);
    }
    return index;
  }
}
