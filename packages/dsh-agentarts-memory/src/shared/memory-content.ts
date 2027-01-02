/**
 * Conservative decoding of stored memory content, shared by the host renderer
 * and the client presentation layer. Known storage wrappers are unwrapped only
 * when every meaningful field can be preserved; any other shape keeps its
 * literal body.
 *
 * @module dsh-agentarts-memory/shared/memory-content
 */
import { parseMemorySummary } from './memory-summary.js';

/** The content fields {@link memoryBody} reads from a hit. */
export interface MemoryContentInput {
  content: string;
  strategyType?: string;
}

/** Parsed JSON object body, when the text is a JSON object. */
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
  return undefined;
}

/** Semantic fact, recognized only when the record carries nothing else. */
export function readFact(text: string): string | undefined {
  const record = readObject(text);
  if (!record || Object.keys(record).length !== 1) return undefined;
  const { fact } = record;
  return typeof fact === 'string' && fact.trim() !== '' ? fact : undefined;
}

/** Preference wrapper fields, when every present field is recognized and well-formed. */
export interface MemoryPreference {
  preference: string;
  context?: string;
  categories?: string[];
}

const PREFERENCE_FIELDS = new Set(['preference', 'context', 'categories']);

/** Preference fields, recognized only when every field can be preserved. */
export function readPreference(text: string): MemoryPreference | undefined {
  const record = readObject(text);
  if (!record || Object.keys(record).some((key) => !PREFERENCE_FIELDS.has(key))) {
    return undefined;
  }
  const { preference, context, categories } = record;
  if (typeof preference !== 'string' || !preference.trim()) return undefined;
  if (context !== undefined && typeof context !== 'string') return undefined;
  if (
    categories !== undefined &&
    (!Array.isArray(categories) ||
      categories.some((category) => typeof category !== 'string' || /[,\r\n]/.test(category)))
  ) {
    return undefined;
  }

  return {
    preference,
    ...(context === undefined ? {} : { context }),
    ...(categories === undefined ? {} : { categories: (categories as string[]).slice() }),
  };
}

/** Render a recognized preference wrapper; unrecognized shapes stay untouched. */
function renderPreference(text: string): string | undefined {
  const parsed = readPreference(text);
  if (!parsed) return undefined;
  let body = parsed.preference;
  if (parsed.context?.trim()) body += `\nContext: ${parsed.context}`;
  if (parsed.categories?.length) body += `\nCategories: ${parsed.categories.join(', ')}`;
  return body;
}

/** Parsed summary wrapper. */
export interface MemorySummaryContent {
  summary: string;
  topics: Array<{ name: string; body: string }>;
}

/** Summary wrapper, recognized only when it parses as the emitted format. */
export function readSummary(text: string): MemorySummaryContent | undefined {
  if (!text.startsWith('<global_summary')) return undefined;
  return parseMemorySummary(text) ?? undefined;
}

/** Render a recognized summary wrapper; unrecognized markup stays untouched. */
function renderSummary(text: string): string | undefined {
  const parsed = readSummary(text);
  if (!parsed) return undefined;
  if (!parsed.topics.length) return parsed.summary;
  const topics = parsed.topics.map(({ name, body }) => `${name}:\n${body}`);
  return [parsed.summary, 'New details:\n' + topics.join('\n\n')].join('\n\n');
}

/** Remove known storage wrappers only when every meaningful field can be preserved. */
export function memoryBody({ content, strategyType }: MemoryContentInput): string {
  let body: string | undefined;
  switch (strategyType) {
    case 'semantic': body = readFact(content); break;
    case 'user_preference': body = renderPreference(content); break;
    case 'summary': body = renderSummary(content); break;
  }
  return body !== undefined && body.length < content.length ? body : content;
}

/**
 * The identity of an ID-less hit: its whitespace-collapsed text. Formatting
 * differences (line breaks, runs of spaces) must not turn one memory into two.
 *
 * @param content - the memory text
 */
export function normalizedContent(content: string): string {
  return content.replace(/\s+/g, ' ').trim();
}
