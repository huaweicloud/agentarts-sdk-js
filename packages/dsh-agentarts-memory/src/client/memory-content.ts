import { readFact, readPreference, readSummary } from '../shared/memory-content.js';

/** Readable text for the reference UI only. Unknown shapes keep their original text. */
export function memoryContentView(
  content: string,
  strategyType?: string,
): { preview: string; detail: string } {
  const text = content.trim();
  switch (strategyType) {
    case 'summary': {
      // Recognize only the emitted wrappers. Unknown markup stays literal text.
      const parsed = readSummary(text);
      if (parsed) {
        return {
          preview: parsed.summary,
          detail: [parsed.summary, ...parsed.topics.map(({ name, body }) => name + '\n' + body)]
            .join('\n\n'),
        };
      }
      break;
    }
    case 'semantic': {
      // The host and UI share one conservative decoder: extra fields keep the
      // full body instead of being silently dropped from the preview.
      const fact = readFact(text);
      if (fact !== undefined) {
        const body = fact.trim();
        return { preview: body, detail: body };
      }
      break;
    }
    case 'user_preference': {
      const parsed = readPreference(text);
      if (parsed) {
        const body = parsed.preference.trim();
        const categoryText = parsed.categories
          ? parsed.categories.map((value) => value.trim()).filter(Boolean).join(' · ')
          : '';
        return {
          preview: body,
          detail: [body, parsed.context?.trim() ?? '', categoryText]
            .filter(Boolean).join('\n\n'),
        };
      }
      break;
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
