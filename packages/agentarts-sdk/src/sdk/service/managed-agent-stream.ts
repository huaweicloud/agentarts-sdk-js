import type { RequestResult } from './http-client.js';

/** Split UTF-8 input on SSE line endings, including a CRLF split between chunks. */
async function* sseLines(
  bytes: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let partialLine = '';
  let endedWithCr = false;
  for await (const chunk of bytes) {
    if (signal.aborted) return;
    let text = decoder.decode(chunk, { stream: true });
    if (!text) continue;
    if (endedWithCr && text.startsWith('\n')) text = text.slice(1);
    endedWithCr = text.endsWith('\r');

    let start = 0;
    for (const ending of text.matchAll(/\r\n|[\r\n]/g)) {
      yield partialLine + text.slice(start, ending.index);
      partialLine = '';
      start = ending.index + ending[0].length;
    }
    partialLine += text.slice(start);
  }
  // Only a natural EOF can complete the last event. Cancellation discards partial UTF-8 and JSON.
  if (signal.aborted) return;
  partialLine += decoder.decode();
  if (partialLine) yield partialLine;
  // A final complete JSON event may arrive without a terminating blank line.
  yield '';
}

// Gateways can include structured diagnostics alongside the chat.error message.
function redactDiagnostic(value: unknown, key: string): unknown {
  if (typeof value === 'string') return value.replaceAll(key, '[REDACTED]');
  if (Array.isArray(value)) return value.map((item) => redactDiagnostic(item, key));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        name.replaceAll(key, '[REDACTED]'),
        redactDiagnostic(item, key),
      ]),
    );
  }
  return value;
}

/** Decode the named JSON events emitted by both chat and history endpoints. */
async function* readFrames<T>(
  result: RequestResult,
  signal: AbortSignal,
  memoryKey?: string,
): AsyncGenerator<T> {
  let event = '';
  let id: string | undefined;
  let data: string[] = [];
  for await (const line of sseLines(result.iterBytes(signal), signal)) {
    if (signal.aborted) return;
    if (line === '') {
      if (data.length) {
        let payload: unknown;
        try {
          payload = JSON.parse(data.join('\n'));
        } catch {
          // A native JSON parse error can expose part of a private message.
          throw new SyntaxError('Invalid JSON in Managed Agent SSE data');
        }
        yield {
          ...(id === undefined ? {} : { id }),
          event: event || 'message',
          data:
            event === 'chat.error' && memoryKey ? redactDiagnostic(payload, memoryKey) : payload,
        } as T;
      }
      event = '';
      id = undefined;
      data = [];
      continue;
    }

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'data') data.push(value);
    if (field === 'event') event = value;
    if (field === 'id' && !value.includes('\0')) id = value;
  }
}

export function parseManagedAgentStream<T>(
  result: RequestResult,
  memoryKey?: string,
): AsyncGenerator<T> {
  const controller = new AbortController();
  let started = false;
  async function* read(): AsyncGenerator<T> {
    started = true;
    try {
      yield* readFrames<T>(result, controller.signal, memoryKey);
    } finally {
      result.close();
    }
  }

  // Wake a pending next() before queuing return/throw on the generator. Before the
  // first next() there is no reader or generator finally block to close the body.
  const cancel = () => {
    controller.abort();
    if (!started) result.close();
  };
  const frames = read();
  const finish = frames.return.bind(frames);
  const fail = frames.throw.bind(frames);
  frames.return = (value) => {
    cancel();
    return finish(value);
  };
  frames.throw = (error) => {
    cancel();
    return fail(error);
  };
  return frames;
}
