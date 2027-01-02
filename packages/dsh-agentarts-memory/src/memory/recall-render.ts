import { CHARS_PER_TOKEN } from '../shared/memory-budget.js';
import { renderMemory, renderFragments, type MemoryRef, type PositionedFragment } from './context.js';
import type { MemoryHit } from './search-shape.js';

export interface RenderedBlock {
  block: string;
  included: MemoryHit[];
  refs: MemoryRef[];
}

/** Fit complete lines including their source labels, header and separators. */
export function fitMemoryBlock(
  header: string,
  hits: MemoryHit[],
  limits: { tokenBudget: number; historyAvailable?: boolean },
  section: 'preferences' | 'task' = 'task',
): RenderedBlock {
  const fragments: PositionedFragment[] = [];
  const included: MemoryHit[] = [];
  let remaining = Math.round(limits.tokenBudget * CHARS_PER_TOKEN) - header.length;
  for (const hit of hits) {
    const record = section === 'preferences' && !hit.strategyType
      ? { ...hit, strategyType: 'user_preference' }
      : hit;
    const source = limits.historyAvailable ? hit.sessionId : undefined;
    const text = renderMemory(record, source, section === 'task');
    if (text.length + 1 > remaining) continue;
    fragments.push({ text, hit: record });
    included.push(hit);
    remaining -= text.length + 1;
  }
  if (!fragments.length) return { block: '', included, refs: [] };
  const { text, refs } = renderFragments(header, fragments);
  return { block: text, included, refs };
}
