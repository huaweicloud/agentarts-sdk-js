/**
 * Standing-preference selection for the first admitted user input of a
 * session (RFC 0005). Extracted from recall.ts so the preference lane owns
 * its own rules: a condition-only search carries no meaningful score, so
 * candidates are ordered by trusted update time, and conflicts are decided
 * only by reliable, conservative mutual-exclusion patterns — never by generic
 * text similarity, which both misses real conflicts and invents false ones.
 *
 * @module dsh-agentarts-memory/memory/preferences
 */

import { renderFragments, type MemoryRef, type PositionedFragment } from './context.js';
import { normalizedContent, type MemoryHit } from './search-shape.js';

/** Rough characters-per-token ratio used for the injection budget (conservative). */
export const CHARS_PER_TOKEN = 3;

/** Candidates the preference read asks the service for (RFC 0005). */
export const PREFERENCE_TOP_K = 10;

/**
 * Header of the standing-preferences section of an injected message. The
 * current-turn override is the load-bearing clause: a standing preference
 * never outranks what the user asks for right now.
 */
export const PREFERENCE_HEADER = 'Standing user preferences. Current requests take precedence.';

/**
 * Reply-language preferences: the one family whose values are provably
 * mutually exclusive ("回复用中文" vs "回复用英文" cannot both hold). Anything
 * outside this template never conflicts structurally, however similar the
 * texts look.
 */
const LANGUAGE_PREFERENCE =
  /^\s*(?:(?:请)?(?:默认)?(?:回复|回答|输出)\s*(?:请)?(?:使用|用)?|(?:请)?(?:默认)?(?:使用|用)|(?:reply|respond|answer)\s+(?:in\s+)?)\s*(中文|汉语|简体中文|簡體中文|繁体中文|繁體中文|chinese|英文|英语|english|日文|日语|japanese|法文|法语|french|德文|德语|german)\s*(?:回复|回答|输出|作答|please)?[。.!！]?\s*$/i;

/** The language a preference text fixes, normalized across aliases. */
const LANGUAGE_ALIASES: Record<string, string> = {
  中文: 'zh',
  汉语: 'zh',
  简体中文: 'zh-Hans',
  簡體中文: 'zh-Hans',
  繁体中文: 'zh-Hant',
  繁體中文: 'zh-Hant',
  chinese: 'zh',
  英文: 'en',
  英语: 'en',
  english: 'en',
  日文: 'ja',
  日语: 'ja',
  japanese: 'ja',
  法文: 'fr',
  法语: 'fr',
  french: 'fr',
  德文: 'de',
  德语: 'de',
  german: 'de',
};

/** The normalized language a preference text fixes, when it is a language preference. */
function languageOf(content: string): string | undefined {
  const match = LANGUAGE_PREFERENCE.exec(content);
  const raw = match?.[1]?.toLowerCase();
  return raw !== undefined ? (LANGUAGE_ALIASES[raw] ?? raw) : undefined;
}

/** What a conflict between two candidates means for their fate. */
export type ConflictOutcome = 'keep-first' | 'keep-second' | 'drop-both';

/**
 * Decide a conflict between two preference candidates. `undefined` when they
 * do not conflict. Two candidates conflict only when both fix the same
 * exclusive slot (the reply language) to different values; the resolution is
 * by trusted update time when both carry one, otherwise both are omitted —
 * an unresolvable contradiction must not reach the model at all.
 */
export function preferenceConflict(
  first: MemoryHit,
  second: MemoryHit,
): ConflictOutcome | undefined {
  const a = languageOf(first.content);
  const b = languageOf(second.content);
  if (a === undefined || b === undefined || a === b) return undefined;
  // Generic Chinese permits either script. Two explicit script choices conflict.
  if ((a === 'zh' && b.startsWith('zh-')) || (b === 'zh' && a.startsWith('zh-'))) return undefined;
  const at = first.version ?? '';
  const bt = second.version ?? '';
  if (at !== '' && bt !== '' && at !== bt) return at > bt ? 'keep-first' : 'keep-second';
  return 'drop-both';
}

/**
 * Select preference candidates from a condition-only search (RFC 0005): no
 * vector score is trusted, so the order is applicability by recency — newest
 * trusted update time first — with score only as a stable tie-breaker.
 * Duplicate ids, duplicate texts and structural conflicts are resolved here,
 * on the *complete* candidate set, before any dedup against what the session
 * already shows: a visible correction must suppress the superseded value, not
 * unmask it.
 *
 * @param hits - the raw preference hits
 * @returns the selected candidates, best first
 */
export function selectPreferences(hits: unknown): MemoryHit[] {
  const usable = (Array.isArray(hits) ? hits : []).filter(
    (hit) =>
      typeof (hit as MemoryHit)?.content === 'string' &&
      (hit as MemoryHit).content.trim() !== '' &&
      ((hit as MemoryHit).strategyType === '' ||
        (hit as MemoryHit).strategyType === 'user_preference'),
  ) as MemoryHit[];
  const byKey = new Map<string, MemoryHit>();
  for (const hit of usable) {
    const key = hit.id ? 'id:' + hit.id : 'text:' + normalizedContent(hit.content);
    const prior = byKey.get(key);
    if (!prior || (hit.version ?? '') > (prior.version ?? '')) byKey.set(key, hit);
  }
  // Two records can carry the same preference text under different ids (for
  // example after a re-extraction): the newest rendering wins, once.
  const byContent = new Map<string, MemoryHit>();
  for (const hit of byKey.values()) {
    const key = normalizedContent(hit.content);
    const prior = byContent.get(key);
    if (!prior || (hit.version ?? '') > (prior.version ?? '')) byContent.set(key, hit);
  }
  const candidates = [...byContent.values()];
  const dropped = new Set<MemoryHit>();
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i]!;
      const b = candidates[j]!;
      const outcome = preferenceConflict(a, b);
      if (outcome === undefined) continue;
      if (outcome === 'keep-first') dropped.add(b);
      else if (outcome === 'keep-second') dropped.add(a);
      else {
        dropped.add(a);
        dropped.add(b);
      }
    }
  }
  return candidates
    .filter((hit) => !dropped.has(hit))
    .sort((a, b) => {
      const av = a.version ?? '';
      const bv = b.version ?? '';
      if (av !== bv) return av < bv ? 1 : -1;
      return b.score - a.score;
    });
}

/** Result of {@link renderPreferenceBlock}: the text plus the hits it contains. */
export interface RenderedPreference {
  block: string;
  included: MemoryHit[];
  refs: MemoryRef[];
}

/**
 * Render the standing-preferences section. Every line renders bare: the
 * section header already says these are user preferences, so a per-line
 * `(user_preference)` label repeated under the same header is noise — the
 * strategyType still rides the refs' presentation metadata.
 *
 * @param hits - preference candidates
 * @param limits - token budget for the section
 */
export function renderPreferenceBlock(
  hits: unknown,
  limits: { tokenBudget: number },
): RenderedPreference {
  const selected = selectPreferences(hits);
  if (!selected.length) { return { block: '', included: [], refs: [] }; }
  // The budget caps the whole section (RFC 0009): the header is deducted
  // first, and what remains buys preference lines — the header never
  // displaces a preference, and the section never exceeds the budget.
  const budgetChars = Math.max(120, Math.round(limits.tokenBudget * CHARS_PER_TOKEN));
  const contentBudget = Math.max(0, budgetChars - PREFERENCE_HEADER.length - 1);
  const fragments: PositionedFragment[] = [];
  const included: MemoryHit[] = [];
  let used = 0;
  for (const hit of selected) {
    const text = `- ${hit.content}`;
    if (used + text.length + 1 > contentBudget) continue;
    // The ref's strategyType falls back to user_preference for strategyless
    // hits: a bare line carries no label, so without this the client's
    // fallback would project these as the generic "memory" class. Only the
    // ref changes — `included` keeps the original hit objects untouched.
    fragments.push({ text, hit: { ...hit, strategyType: hit.strategyType || 'user_preference' } });
    included.push(hit);
    used += text.length + 1;
  }
  if (fragments.length === 0) return { block: '', included: [], refs: [] };
  const { text, refs } = renderFragments(PREFERENCE_HEADER, fragments);
  return { block: text, included, refs };
}
