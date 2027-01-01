import { parseMemorySummary } from '../shared/memory-summary.js';

/** Readable text for the reference UI only. Unknown shapes keep their original text. */
export function memoryContentView(
  content: string,
  strategyType?: string,
): { preview: string; detail: string } {
  const text = content.trim();
  switch (strategyType) {
    case 'summary': {
      // Recognize only the emitted wrappers. Unknown markup stays literal text.
      const parsed = parseMemorySummary(text);
      if (parsed) {
        return {
          preview: parsed.summary,
          detail: [parsed.summary, ...parsed.topics.map(({ name, body }) => name + '\n' + body)]
            .join('\n\n'),
        };
      }
      break;
    }
    case 'semantic':
    case 'user_preference': {
      if (!text.startsWith('{')) break;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        break;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) break;
      const { fact, preference, context, categories } = parsed as Record<string, unknown>;
      if (strategyType === 'semantic' && typeof fact === 'string' && fact.trim()) {
        return { preview: fact.trim(), detail: fact.trim() };
      }
      if (strategyType !== 'user_preference' || typeof preference !== 'string' || !preference.trim()) break;
      const body = preference.trim();
      const categoryText = Array.isArray(categories) && categories.every((value) => typeof value === 'string')
        ? categories.map((value: string) => value.trim()).filter(Boolean).join(' · ')
        : '';
      return {
        preview: body,
        detail: [body, typeof context === 'string' ? context.trim() : '', categoryText]
          .filter(Boolean).join('\n\n'),
      };
    }
    case 'episodic': {
      const segments = text.split(/\s+→\s+/).map((segment) => segment.trim()).filter(Boolean);
      return { preview: segments[0] ?? text, detail: segments.join('\n\n') || text };
    }
    case 'procedural': {
      // Extraction can wrap the emitted block in an ordered-list item
      // ("1. **Title**: ..."). Strip only that wrapper — never a leading
      // number that is not followed by the fixed Title marker.
      const body = text.replace(/^\d{1,3}[.)][ \t]+(?=\*\*Title\*\*:[ \t]*\S)/i, '');
      const title = /^\*\*Title\*\*:[ \t]*(\S[^\r\n]*)/i.exec(body)?.[1]?.trim();
      if (!title) break;
      const detail = body
        .replace(/^\*\*Source\*\*:[ \t]*auto_extracted[ \t]*$/im, '')
        .replace(/^\*\*Title\*\*:[ \t]*/i, '')
        .trim();
      return { preview: title, detail };
    }
  }
  return { preview: text, detail: text };
}
