import { XMLParser } from 'fast-xml-parser';

/** Readable text for the reference UI only. Unknown shapes keep their original text. */
export function memoryContentView(
  content: string,
  strategyType?: string,
): { preview: string; detail: string } {
  const text = content.trim();
  switch (strategyType) {
    case 'summary': {
      // Recognize only the emitted wrappers. Unknown markup stays literal text.
      const view = summaryView(text);
      if (view) return view;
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

interface SummaryNode {
  readonly tag: string;
  readonly text: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly SummaryNode[];
}

const TEXT_NODE = '#text';
const ATTRIBUTE_GROUP = ':@';

// The remembered summary is an XML fragment with two sibling roots, so it is wrapped
// in one synthetic root for validation and parsing, then unwrapped.
const SUMMARY_WRAPPER = 'agentarts-summary';
const SUMMARY_PARSER = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  textNodeName: TEXT_NODE,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
  htmlEntities: true,
  allowBooleanAttributes: false,
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeNodes(raw: unknown): SummaryNode[] | null {
  if (!Array.isArray(raw)) return null;
  const nodes: SummaryNode[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) return null;
    const keys = Object.keys(entry);
    if (keys.includes(TEXT_NODE)) {
      if (keys.length !== 1 || typeof entry[TEXT_NODE] !== 'string') return null;
      nodes.push({ tag: TEXT_NODE, text: entry[TEXT_NODE], attributes: {}, children: [] });
      continue;
    }
    const tagKeys = keys.filter((key) => key !== ATTRIBUTE_GROUP);
    if (tagKeys.length !== 1) return null;
    const tag = tagKeys[0];
    const rawChildren = entry[tag];
    if (!Array.isArray(rawChildren)) return null;
    const children = normalizeNodes(rawChildren);
    if (!children) return null;
    const rawAttributes = entry[ATTRIBUTE_GROUP] ?? {};
    if (!isPlainObject(rawAttributes)) return null;
    const attributes: Record<string, string> = {};
    for (const [name, value] of Object.entries(rawAttributes)) {
      if (typeof value !== 'string') return null;
      attributes[name] = value;
    }
    nodes.push({ tag, text: '', attributes, children });
  }
  return nodes;
}

function readSummaryDocument(text: string): SummaryNode[] | null {
  // Declarations, comments and CDATA are not part of the emitted wrappers.
  if (text.includes('<!') || text.includes('<?')) return null;
  let parsed: unknown;
  try {
    parsed = SUMMARY_PARSER.parse(`<${SUMMARY_WRAPPER}>${text}</${SUMMARY_WRAPPER}>`, {
      allowBooleanAttributes: false,
    });
  } catch {
    return null;
  }
  const nodes = normalizeNodes(parsed);
  if (!nodes || nodes.length !== 1) return null;
  const [root] = nodes;
  if (root.tag !== SUMMARY_WRAPPER || Object.keys(root.attributes).length > 0) return null;
  return [...root.children];
}

function elementText(element: SummaryNode): string | null {
  let text = '';
  for (const child of element.children) {
    if (child.tag !== TEXT_NODE) return null;
    text += child.text;
  }
  return text;
}

function summaryView(text: string): { preview: string; detail: string } | null {
  const nodes = readSummaryDocument(text);
  if (!nodes) return null;

  const elements: SummaryNode[] = [];
  for (const node of nodes) {
    if (node.tag === TEXT_NODE) {
      if (node.text.trim() !== '') return null;
      continue;
    }
    elements.push(node);
  }
  if (elements.length < 1 || elements.length > 2) return null;

  const [globalSummary, delta] = elements;
  if (globalSummary.tag !== 'global_summary' || Object.keys(globalSummary.attributes).length > 0) {
    return null;
  }
  const main = elementText(globalSummary)?.trim();
  if (!main) return null;

  const topics: string[] = [];
  if (delta) {
    if (delta.tag !== 'delta_detailed_summary' || Object.keys(delta.attributes).length > 0) {
      return null;
    }
    for (const child of delta.children) {
      if (child.tag === TEXT_NODE) {
        if (child.text.trim() !== '') return null;
        continue;
      }
      if (child.tag !== 'topic') return null;
      const attributeNames = Object.keys(child.attributes);
      if (attributeNames.length !== 1 || attributeNames[0] !== 'name') return null;
      const name = child.attributes.name;
      const body = elementText(child)?.trim();
      if (!name || !body) return null;
      topics.push(name + '\n' + body);
    }
  }

  return { preview: main, detail: [main, ...topics].join('\n\n') };
}
