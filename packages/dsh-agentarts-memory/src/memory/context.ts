/** Session-local, reconstructible view of AgentArts memories still visible to the model. */
import { createHash } from 'node:crypto';
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session';
import type { MemoryHit } from './search-shape.js';

/** The digest verifies the visible line after tool pruning or a message projection. */
export interface MemoryRef {
  id: string;
  version: string;
  digest: string;
  contentDigest?: string;
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('base64');
}

/** Both producers emit one complete line per hit, including its score. */
export function renderMemory(hit: MemoryHit): string {
  return `- [${(hit.score ?? 0).toFixed(2)}] (${hit.strategyType || 'memory'}) ${hit.content}`;
}

export function memoryRef(hit: MemoryHit): MemoryRef {
  return {
    id: hit.id,
    version: hit.version ?? '',
    digest: digest(renderMemory(hit)),
    ...(!hit.id && { contentDigest: digest(hit.content) }),
  };
}

function hitKey(hit: MemoryHit): string {
  return hit.id ? 'id:' + hit.id : 'text:' + digest(hit.content);
}

/** Replacements can leave original metadata on a truncated or entirely different body. */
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
  const counts = new Map<string, number>();
  for (const block of message.content) {
    if (block.type !== 'text') continue;
    for (const line of block.text.split('\n')) {
      if (!line.startsWith('- [')) continue;
      const key = digest(line);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return refs.filter((ref) => {
    if (
      typeof ref?.id !== 'string' ||
      typeof ref.version !== 'string' ||
      (!ref.id && typeof ref.contentDigest !== 'string')
    )
      return false;
    const count = counts.get(ref.digest);
    if (!count) return false;
    counts.set(ref.digest, count - 1);
    return true;
  });
}

// Bound temporary range snapshots, including after many turns without searches.
const READ_LIMIT = 1024;
const MAX_NODE_GAP = 32;

/** Older 0.2.2 hosts expose only the synchronous range reader. */
async function read(session: Session, start: number, end: number) {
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
    const keys = refs.map((ref) => (ref.id ? 'id:' + ref.id : 'text:' + ref.contentDigest));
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

  /** Share one reader and catch up with commits made while a range read awaited. */
  async filter(session: Session, hits: Map<string, MemoryHit>): Promise<MemoryHit[]> {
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
    const fresh: MemoryHit[] = [];
    candidates: for (const [key, hit] of hits) {
      for (const version of this.byId.get(key)?.values() ?? []) {
        if (version >= (hit.version ?? '')) continue candidates;
      }
      fresh.push(hit);
    }
    return fresh;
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
    let index = this.sessions.get(session);
    if (!index) {
      index = new SessionIndex();
      this.sessions.set(session, index);
    }
    return { total: unique.size, fresh: await index.filter(session, unique) };
  }
}
