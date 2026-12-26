import type { RequestResult } from './http-client.js';
import { redactPlaygroundDiagnostic } from './managed-agent-playground.js';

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

/** Decode JSON events, preserving the SSE fields used by Managed Chat. */
export async function* readFrames(
  result: RequestResult,
  signal: AbortSignal,
  redact?: (text: string) => string,
): AsyncGenerator<JsonFrame> {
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
            event === 'chat.error' && redact
              ? redactPlaygroundDiagnostic(payload, redact)
              : payload,
        };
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

interface JsonFrame {
  id?: string;
  event: string;
  data: unknown;
}

export function parseManagedAgentStream<T>(
  result: RequestResult,
  redact?: (text: string) => string,
): AsyncGenerator<T> {
  return consumeSse(result, (signal) => readFrames(result, signal, redact) as AsyncGenerator<T>);
}

export function consumeSse<T>(
  result: RequestResult,
  consume: (signal: AbortSignal) => AsyncGenerator<T>,
): AsyncGenerator<T> {
  const controller = new AbortController();
  let started = false;
  async function* read(): AsyncGenerator<T> {
    started = true;
    try {
      yield* consume(controller.signal);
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
