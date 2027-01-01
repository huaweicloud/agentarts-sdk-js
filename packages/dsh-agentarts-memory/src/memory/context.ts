/** Session-local, reconstructible view of AgentArts memories still visible to the model. */
import { createHash } from 'node:crypto';
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session';
import { normalizedContent, type MemoryHit } from './search-shape.js';
import { parseMemorySummary } from '../shared/memory-summary.js';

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
  /**
   * Digest of the normalized content. Stored on every ref (not only ID-less
   * ones): with no trusted version to order by, a same-ID hit whose content
   * differs from the visible copy stays fresh instead of being suppressed
   * (RFC 0001 / S8).
   */
  contentDigest: string;
  /** Index of the text block within the message content. */
  block: number;
  /** Start offset within that block's text. */
  start: number;
  /** End offset within that block's text. */
  end: number;
  /**
   * Presentation metadata for this reference: where the memory body sits
   * inside the fragment, plus its type and canonical record times. Purely
   * additive — the dedup/verification path never reads it, so refs persisted
   * without it (older builds) verify exactly as before. Set only when the
   * fragment provably ends with the hit's nonblank content, so the offset is
   * never a guess; carries no content body of its own.
   */
  presentation?: {
    /**
     * UTF-16 offset from {@link MemoryRef.start} to where the hit's content
     * begins within the rendered fragment. Relative on purpose: shifting the
     * ref (embedding below a prefix) keeps it valid.
     */
    contentOffset: number;
    /** The hit's strategy type, absent when the record carried none. */
    strategyType?: string;
    /** Record creation time in epoch ms, absent when the wire carried none. */
    createdAt?: number;
    /** Record update time in epoch ms, absent when the wire carried none. */
    updatedAt?: number;
  };
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('base64');
}

function readObject(text: string): Record<string, unknown> | undefined {
  if (!text.startsWith('{')) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
}

function renderFact(text: string): string | undefined {
  const record = readObject(text);
  if (!record || Object.keys(record).length !== 1) return undefined;
  const { fact } = record;
  return typeof fact === 'string' && fact.trim() !== '' ? fact : undefined;
}

function renderPreference(text: string): string | undefined {
  const record = readObject(text);
  if (!record || Object.keys(record).some((key) => !['preference', 'context', 'categories'].includes(key))) {
    return undefined;
  }
  const { preference, context, categories } = record;
  if (typeof preference !== 'string' || !preference.trim()) return undefined;
  if (context !== undefined && typeof context !== 'string') return undefined;
  if (categories !== undefined && (
    !Array.isArray(categories) ||
    categories.some((category) => typeof category !== 'string' || /[,\r\n]/.test(category))
  )) return undefined;

  let body = preference;
  if (context?.trim()) body += `\nContext: ${context}`;
  if (categories?.length) body += `\nCategories: ${categories.join(', ')}`;
  return body;
}

function renderSummary(text: string): string | undefined {
  if (!text.startsWith('<global_summary')) return undefined;
  const parsed = parseMemorySummary(text);
  if (!parsed?.topics.length) return parsed?.summary;
  const topics = parsed.topics.map(({ name, body }) => `${name}:\n${body}`);
  return [parsed.summary, 'New details:\n' + topics.join('\n\n')].join('\n\n');
}

/** Remove known storage wrappers only when every meaningful field can be preserved. */
export function memoryBody({ content, strategyType }: MemoryHit): string {
  let body: string | undefined;
  switch (strategyType) {
    case 'semantic': body = renderFact(content); break;
    case 'user_preference': body = renderPreference(content); break;
    case 'summary': body = renderSummary(content); break;
  }
  return body !== undefined && body.length < content.length ? body : content;
}

const MEMORY_LABELS = {
  user_preference: 'Preference: ',
  episodic: 'Episode: ',
  summary: 'Summary: ',
  procedural: 'Procedure: ',
} as const;

/**
 * Render one hit with only the metadata needed to interpret it or read
 * its source. Relevance scores are already reflected in the selection.
 */
export function renderMemory(hit: MemoryHit, sessionId?: string): string {
  const label = Object.hasOwn(MEMORY_LABELS, hit.strategyType)
    ? MEMORY_LABELS[hit.strategyType as keyof typeof MEMORY_LABELS]
    : '';
  const source = sessionId === undefined ? '' : `[session_id=${sessionId}] `;
  return `- ${source}${label}${memoryBody(hit)}`;
}

/**
 * Presentation metadata for one rendered fragment: the offset of the hit's
 * content suffix, plus type and times. Recorded only where it is provably
 * exact — a fragment that does not end with the hit's nonblank content says
 * nothing about where (or whether) that content sits, so it gets nothing.
 * Presentation-only: no content body, so the persisted ref stays a reference.
 */
function presentationOf(hit: MemoryHit, rendered: string): Pick<MemoryRef, 'presentation'> {
  const content = rendered.endsWith(hit.content) ? hit.content : memoryBody(hit);
  if (content.trim() === '' || !rendered.endsWith(content)) return {};
  return {
    presentation: {
      contentOffset: rendered.length - content.length,
      ...(hit.strategyType !== '' && { strategyType: hit.strategyType }),
      ...(hit.createdAt !== undefined && { createdAt: hit.createdAt }),
      ...(hit.updatedAt !== undefined && { updatedAt: hit.updatedAt }),
    },
  };
}

/** The reference for one exact rendered fragment placed at `start` of block `block`. */
function refFor(hit: MemoryHit, rendered: string, block: number, start: number): MemoryRef {
  return {
    id: hit.id,
    version: hit.version ?? '',
    digest: digest(rendered),
    contentDigest: digest(normalizedContent(hit.content)),
    block,
    start,
    end: start + rendered.length,
    ...presentationOf(hit, rendered),
  };
}

/** The reference for a fragment rendered by {@link renderMemory} at `start` of text block `block`. */
export function memoryRef(
  hit: MemoryHit,
  block: number,
  start: number,
): MemoryRef {
  return refFor(hit, renderMemory(hit), block, start);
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

/**
 * Shift every ref of a render by a prefix length, for embedding below other
 * text. `presentation.contentOffset` is relative to `start`, so it shifts
 * with the ref and needs no adjustment of its own.
 */
export function offsetRefs(refs: readonly MemoryRef[], offset: number): MemoryRef[] {
  return refs.map((ref) => ({ ...ref, start: ref.start + offset, end: ref.end + offset }));
}

/** The dedup key of one hit: its record id, or the digest of its normalized text. */
export function memoryKey(hit: MemoryHit): string {
  return hit.id ? 'id:' + hit.id : 'text:' + digest(normalizedContent(hit.content));
}

/** The lookup key of a ref — same space as {@link memoryKey}. */
function refKey(ref: MemoryRef): string {
  return ref.id ? 'id:' + ref.id : 'text:' + ref.contentDigest;
}

/** The visible identity of one hit: its version plus, when there is none to order by, its content. */
function hitIdentity(hit: MemoryHit): { version: string; contentDigest: string } {
  return { version: hit.version ?? '', contentDigest: digest(normalizedContent(hit.content)) };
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
  private readonly byId = new Map<
    string,
    Map<number, { version: string; contentDigest?: string }>
  >();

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
      const versions =
        this.byId.get(key) ?? new Map<number, { version: string; contentDigest?: string }>();
      versions.set(event.seq, {
        version: refs[i].version,
        ...(refs[i].contentDigest !== undefined && { contentDigest: refs[i].contentDigest }),
      });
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

  /**
   * Keep only the hits the model does not already see. A hit is suppressed
   * when a visible copy of the same key is at least as new:
   * - both sides carry a trusted version — the usual comparison;
   * - the hit carries none — only an identical content digest under a
   *   versionless visible copy suppresses it; a same-ID hit whose body
   *   changed stays fresh (RFC 0001), and a legacy ref without a digest
   *   never suppresses;
   * - the visible copy carries none but the hit does — unordered, keep the
   *   hit (a small duplicate beats hiding changed content).
   */
  async filter(session: Session, hits: Map<string, MemoryHit>): Promise<MemoryHit[]> {
    await this.sync(session);
    const fresh: MemoryHit[] = [];
    candidates: for (const [key, hit] of hits) {
      const identity = hitIdentity(hit);
      for (const seen of this.byId.get(key)?.values() ?? []) {
        if (identity.version !== '' && seen.version !== '') {
          if (seen.version >= identity.version) continue candidates;
          continue;
        }
        if (
          identity.version === '' &&
          seen.version === '' &&
          seen.contentDigest !== undefined &&
          seen.contentDigest === identity.contentDigest
        ) {
          continue candidates;
        }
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
      const key = memoryKey(hit);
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
