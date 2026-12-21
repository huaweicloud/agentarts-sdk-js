import { describe, expect, it, vi } from 'vitest';

import { RequestResult } from 'agentarts-sdk/sdk/service/http-client';
import { parseManagedAgentStream } from 'agentarts-sdk/sdk/service/managed-agent-stream';
import { createPlaygroundDiagnosticRedactor } from '@huaweicloud/agentarts-sdk/sdk/service';

const truncatedUtf8 = Uint8Array.of(0xf0, 0x9f, 0x8c);

function responseResult(body: ReadableStream<Uint8Array>): RequestResult {
  return new RequestResult({
    success: true,
    statusCode: 200,
    streaming: true,
    rawResponse: new Response(body),
  });
}

function streamResult(text: string, onCancel?: () => void): RequestResult {
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // One byte per chunk splits UTF-8 characters and every CRLF boundary.
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      if (!onCancel) controller.close();
    },
    cancel: onCancel,
  });
  return responseResult(body);
}

describe('parseManagedAgentStream', () => {
  it('preserves protocol fields and does not redact a replacement twice for short OBS tokens', async () => {
    const url = 'https://obs.example.test/x?Signature=E&AccessKeyId=e';
    const data = {
      session_id: 'sess',
      request_id: 'req',
      event_type: 'chat.error',
      error: 'E/e',
      detail: { E: 'e' },
    };
    const redact = createPlaygroundDiagnosticRedactor({
      query: 'test',
      skills: [{ obs: { name: 'test', obs_url: url } }],
    });
    expect(redact!(url)).toBe('[REDACTED]');
    const stream = parseManagedAgentStream(
      streamResult(`id: req\nevent: chat.error\ndata: ${JSON.stringify(data)}\n\n`),
      redact,
    );
    expect((await stream.next()).value).toEqual({
      id: 'req',
      event: 'chat.error',
      data: {
        session_id: 'sess',
        request_id: 'req',
        event_type: 'chat.error',
        error: '[REDACTED]/[REDACTED]',
        'd[REDACTED]tail': { '[REDACTED]': '[REDACTED]' },
      },
    });
    await stream.return(undefined);
  });
  it('redacts the OBS signature in Playground error diagnostics and preserves frame metadata', async () => {
    const key = 'signed-test-value';
    const data = {
      session_id: 'session',
      request_id: 'turn',
      event_type: 'chat.error',
      error: `OBS rejected ${key} (${key})`,
      details: [{ message: key }],
    };
    // The gateway can escape characters when serializing its error payload.
    const json = JSON.stringify(data).replaceAll(key, '\\u0073' + key.slice(1));
    const stream = parseManagedAgentStream(
      streamResult(`id: turn\nevent: chat.error\ndata: ${json}\n\n`),
      createPlaygroundDiagnosticRedactor({
        query: 'test',
        skills: [
          { obs: { name: 'review', obs_url: `https://example.test/review.zip?Signature=${key}` } },
        ],
      }),
    );
    expect((await stream.next()).value).toEqual({
      id: 'turn',
      event: 'chat.error',
      data: {
        ...data,
        error: 'OBS rejected [REDACTED] ([REDACTED])',
        details: [{ message: '[REDACTED]' }],
      },
    });
    await stream.return(undefined);
  });

  it.each(['return', 'throw'] as const)(
    'cancels an unread response on iterator.%s()',
    async (action) => {
      const cancel = vi.fn();
      const stream = parseManagedAgentStream(streamResult('', cancel));
      if (action === 'return') {
        await expect(stream.return(undefined)).resolves.toEqual({ done: true, value: undefined });
      } else {
        const error = new Error('Stop');
        await expect(stream.throw(error)).rejects.toBe(error);
      }
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  describe.each(['return', 'throw'] as const)('iterator.%s() during a pending read', (action) => {
    it.each([
      ['before the first byte', ''],
      ['with incomplete JSON', 'event: chat.delta\ndata: {"text":'],
      ['with incomplete UTF-8', truncatedUtf8],
      [
        'with complete JSON awaiting its SSE delimiter',
        'event: chat.delta\ndata: {"text":"buffered"}\n',
      ],
    ] as const)('cancels the response %s', async (_, prefix) => {
      const cancel = vi.fn();
      let waiting!: () => void;
      const reading = new Promise<void>((resolve) => {
        waiting = resolve;
      });
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>(
        {
          start(current) {
            controller = current;
            if (prefix) {
              current.enqueue(
                typeof prefix === 'string' ? new TextEncoder().encode(prefix) : prefix,
              );
            }
          },
          pull() {
            waiting();
          },
          cancel,
        },
        { highWaterMark: 0 },
      ); // A pull now means the reader needs more bytes.
      const stream = parseManagedAgentStream(responseResult(body));
      const pending = stream.next();
      await reading;
      const stop = new Error('Stop');
      const closing = action === 'return' ? stream.return('closed') : stream.throw(stop);
      const outcomes = Promise.allSettled([pending, closing]);
      try {
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
        const [read, close] = await outcomes;
        expect(read).toEqual({ status: 'fulfilled', value: { done: true, value: undefined } });
        if (action === 'throw') {
          expect(close.status).toBe('rejected');
          if (close.status === 'rejected') expect(close.reason).toBe(stop);
        } else {
          expect(close).toEqual({ status: 'fulfilled', value: { done: true, value: 'closed' } });
        }
        expect(body.locked).toBe(false);
        await stream.return(undefined);
        expect(cancel).toHaveBeenCalledOnce();
      } finally {
        // Let even a failing implementation finish its pending read.
        if (!cancel.mock.calls.length) controller.close();
      }
    });
  });

  it('discards remaining frames in the current chunk when multiple reads are queued', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: 1\n\ndata: 2\n\ndata: 3\n\n'));
      },
      cancel,
    });
    const stream = parseManagedAgentStream(responseResult(body));
    expect(await stream.next()).toEqual({ done: false, value: { event: 'message', data: 1 } });
    const second = stream.next();
    const third = stream.next();
    const stop = stream.return(undefined);
    const done = { done: true, value: undefined };
    expect(await Promise.all([second, third, stop])).toEqual([done, done, done]);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('rejects incomplete UTF-8 at natural EOF', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(truncatedUtf8);
        controller.close();
      },
    });
    const stream = parseManagedAgentStream(responseResult(body));
    await expect(stream.next()).rejects.toThrow(TypeError);
    expect(body.locked).toBe(false);
  });

  it('preserves event names, optional IDs and repeated events with mixed SSE line endings', async () => {
    const result = streamResult(
      ': heartbeat\r\n\r\nevent:web.response\rdata:{"accepted":true}\r\r' +
        'id: 001\nevent: chat.final\ndata: {"text":\ndata: "你好"}\n\n' +
        'event:future.event\r\nid:001\r\ndata:null',
    );
    const frames = [];
    for await (const frame of parseManagedAgentStream(result)) frames.push(frame);
    expect(frames).toEqual([
      { event: 'web.response', data: { accepted: true } },
      { event: 'chat.final', id: '001', data: { text: '你好' } },
      { event: 'future.event', id: '001', data: null },
    ]);
  });

  it('reports invalid JSON without echoing payloads and cancels the response', async () => {
    const cancel = vi.fn();
    const result = streamResult('event: chat.delta\ndata: private-value\n\n', cancel);
    const next = parseManagedAgentStream(result).next();
    await expect(next).rejects.toThrow(/JSON/);
    await expect(next).rejects.not.toThrow(/private-value/);
    expect(cancel).toHaveBeenCalledOnce();
  });
});
