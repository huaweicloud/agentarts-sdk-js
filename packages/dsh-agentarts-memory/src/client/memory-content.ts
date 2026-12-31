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

interface XmlElement {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: readonly XmlNode[];
}

type XmlNode = string | XmlElement;

const INVALID_XML = new Error('invalid XML');

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
]);

function invalidXml(): never {
  throw INVALID_XML;
}

function isXmlSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isAsciiDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 0x30 && code <= 0x39;
}

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isNameStart(ch: string): boolean {
  return isAsciiLetter(ch) || ch === '_' || ch === ':';
}

function isNameChar(ch: string): boolean {
  return isNameStart(ch) || isAsciiDigit(ch) || ch === '-' || ch === '.';
}

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isAsciiDigit(ch) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function parseXmlDocument(source: string): XmlNode[] {
  let index = 0;
  const length = source.length;

  const skipSpace = (): boolean => {
    const start = index;
    while (index < length && isXmlSpace(source[index])) index++;
    return index > start;
  };

  const parseName = (): string => {
    if (index >= length || !isNameStart(source[index])) invalidXml();
    const start = index++;
    while (index < length && isNameChar(source[index])) index++;
    return source.slice(start, index);
  };

  const parseEntity = (): string => {
    const semicolon = source.indexOf(';', index + 1);
    if (semicolon < 0 || semicolon - index > 12) invalidXml();
    const body = source.slice(index + 1, semicolon);
    index = semicolon + 1;
    if (body.startsWith('#')) {
      const hex = body.startsWith('#x') || body.startsWith('#X');
      const digits = body.slice(hex ? 2 : 1);
      if (!digits) invalidXml();
      for (const ch of digits) {
        if (hex ? !isHexDigit(ch) : !isAsciiDigit(ch)) invalidXml();
      }
      const codePoint = Number.parseInt(digits, hex ? 16 : 10);
      if (
        codePoint === 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        invalidXml();
      }
      return String.fromCodePoint(codePoint);
    }
    const named = NAMED_ENTITIES.get(body);
    if (named === undefined) invalidXml();
    return named;
  };

  const parseText = (): string => {
    let value = '';
    while (index < length && source[index] !== '<') {
      if (source[index] === '&') {
        value += parseEntity();
        continue;
      }
      value += source[index++];
    }
    return value;
  };

  const parseAttributeValue = (quote: string): string => {
    let value = '';
    while (index < length) {
      const ch = source[index];
      if (ch === quote) {
        index++;
        return value;
      }
      if (ch === '<') invalidXml();
      if (ch === '&') {
        value += parseEntity();
        continue;
      }
      value += ch;
      index++;
    }
    invalidXml();
  };

  const parseElement = (): XmlElement => {
    index++; // Consume '<'.
    const name = parseName();
    const attributes = new Map<string, string>();
    let selfClosing = false;
    for (;;) {
      const separated = skipSpace();
      if (index >= length) invalidXml();
      const ch = source[index];
      if (ch === '>') {
        index++;
        break;
      }
      if (ch === '/') {
        if (source[index + 1] !== '>') invalidXml();
        index += 2;
        selfClosing = true;
        break;
      }
      if (!separated) invalidXml();
      const attributeName = parseName();
      skipSpace();
      if (source[index] !== '=') invalidXml();
      index++;
      skipSpace();
      const quote = source[index];
      if (quote !== '"' && quote !== "'") invalidXml();
      index++;
      const value = parseAttributeValue(quote);
      if (attributes.has(attributeName)) invalidXml();
      attributes.set(attributeName, value);
    }

    const children: XmlNode[] = [];
    if (!selfClosing) {
      for (;;) {
        if (index >= length) invalidXml();
        if (source[index] !== '<') {
          children.push(parseText());
          continue;
        }
        if (source[index + 1] !== '/') {
          children.push(parseElement());
          continue;
        }
        index += 2;
        const closingName = parseName();
        skipSpace();
        if (source[index] !== '>') invalidXml();
        index++;
        if (closingName !== name) invalidXml();
        break;
      }
    }
    return { name, attributes, children };
  };

  const nodes: XmlNode[] = [];
  while (index < length) {
    if (source[index] !== '<') {
      nodes.push(parseText());
      continue;
    }
    if (source[index + 1] === '/') invalidXml();
    nodes.push(parseElement());
  }
  return nodes;
}

function readXmlDocument(source: string): XmlNode[] | null {
  try {
    return parseXmlDocument(source);
  } catch (error) {
    if (error === INVALID_XML) return null;
    throw error;
  }
}

function elementText(element: XmlElement): string | null {
  let text = '';
  for (const child of element.children) {
    if (typeof child !== 'string') return null;
    text += child;
  }
  return text;
}

function summaryView(text: string): { preview: string; detail: string } | null {
  const nodes = readXmlDocument(text);
  if (!nodes) return null;

  const elements: XmlElement[] = [];
  for (const node of nodes) {
    if (typeof node === 'string') {
      if (node.trim() !== '') return null;
      continue;
    }
    elements.push(node);
  }
  if (elements.length < 1 || elements.length > 2) return null;

  const [globalSummary, delta] = elements;
  if (globalSummary.name !== 'global_summary' || globalSummary.attributes.size > 0) return null;
  const main = elementText(globalSummary)?.trim();
  if (!main) return null;

  const topics: string[] = [];
  if (delta) {
    if (delta.name !== 'delta_detailed_summary' || delta.attributes.size > 0) return null;
    for (const child of delta.children) {
      if (typeof child === 'string') {
        if (child.trim() !== '') return null;
        continue;
      }
      if (child.name !== 'topic' || child.attributes.size !== 1) return null;
      const name = child.attributes.get('name');
      const body = elementText(child)?.trim();
      if (!name || !body) return null;
      topics.push(name + '\n' + body);
    }
  }

  return { preview: main, detail: [main, ...topics].join('\n\n') };
}
