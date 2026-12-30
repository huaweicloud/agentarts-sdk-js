/** Readable text for the reference UI only. Unknown shapes keep their original text. */
export function memoryContentView(
  content: string,
  strategyType?: string,
): { preview: string; detail: string } {
  const text = content.trim();
  switch (strategyType) {
    case 'summary': {
      // Recognize only the emitted wrappers. Unknown markup stays literal text.
      const summary = /^<global_summary>\s*([^<>]+?)\s*<\/global_summary>(?:\s*<delta_detailed_summary>([\s\S]*?)<\/delta_detailed_summary>)?$/.exec(text);
      const main = summary?.[1]?.trim();
      if (!main) break;
      const topics = [];
      let rest = summary?.[2]?.trim() ?? '';
      while (rest) {
        const topic = /^<topic\s+name="([^"<>]+)">\s*([^<>]+?)\s*<\/topic>/.exec(rest);
        if (!topic?.[1] || !topic[2]?.trim()) return { preview: text, detail: text };
        topics.push(topic[1] + '\n' + topic[2].trim());
        rest = rest.slice(topic[0].length).trim();
      }
      return { preview: main, detail: [main, ...topics].join('\n\n') };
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
      const title = /^\*\*Title\*\*:[ \t]*(\S[^\r\n]*)/i.exec(text)?.[1]?.trim();
      if (!title) break;
      const detail = text
        .replace(/^\*\*Source\*\*:[ \t]*auto_extracted[ \t]*$/im, '')
        .replace(/^\*\*Title\*\*:[ \t]*/i, '')
        .replace(/^\*\*(Use Cases|Key Hints|Source)\*\*:/gim, '$1:')
        .trim();
      return { preview: title, detail };
    }
  }
  return { preview: text, detail: text };
}
