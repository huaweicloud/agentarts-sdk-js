import { createServer } from 'node:http';

export const RECORD = {
  id: 'mem-1',
  content: '用户偏好 TypeScript 做新项目',
  strategy_type: 'user_preference',
};

/** One request recorded by the stub server. */
interface RecordedRequest {
  method: string | undefined;
  url: string | undefined;
  authorization: string | undefined;
  contentType: string | undefined;
  body: any;
}

/**
 * Start a stub server that records requests and answers with one canned body.
 *
 * @param options - status (fixed or per-request function), body, delay, extra
 *   headers, and a per-request body override keyed by the request url
 */
export async function startStub(
  options: {
    status?: number | (() => number);
    body?: unknown;
    delayMs?: number | ((url: string | undefined) => number);
    headers?: Record<string, string>;
    responseFor?: (url: string | undefined, body: any) => unknown;
    beforeResponse?: () => Promise<void>;
  } = {},
) {
  const requests: RecordedRequest[] = [];
  const status = options.status ?? 200;
  const body = options.body ?? { records: [{ record: RECORD, score: 0.91 }] };

  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
    });
    request.on('end', () => {
      const requestBody = raw === '' ? undefined : JSON.parse(raw);
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        contentType: request.headers['content-type'],
        body: requestBody,
      });
      const send = () => {
        const current = typeof status === 'function' ? status() : status;
        response.writeHead(current, {
          'content-type': 'application/json',
          ...(options.headers ?? {}),
        });
        response.end(
          current === 204
            ? undefined
            : JSON.stringify(options.responseFor?.(request.url, requestBody) ?? body),
        );
      };
      const delay =
        typeof options.delayMs === 'function' ? options.delayMs(request.url) : options.delayMs;
      if (options.beforeResponse) void options.beforeResponse().then(send);
      else if (delay !== undefined) setTimeout(send, delay);
      else send();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
