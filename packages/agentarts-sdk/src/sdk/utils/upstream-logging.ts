/**
 * Keep upstream HTTP failures from logging request secrets.
 *
 * `@huaweicloud/huaweicloud-sdk-core` 3.1.226 logs the whole failing axios request at ERROR
 * level, including the headers (Authorization, X-Security-Token) and the body. Its client
 * builder does not forward `UserOptions.logger`, so the only hook is the logger of the HTTP
 * client; it is replaced with one that records the status and request id only.
 */

import { getLogger } from './logging.js';

interface UpstreamHttpClient {
  _logger?: unknown;
}

function findUpstreamHttpClient(client: unknown): UpstreamHttpClient | undefined {
  const httpClient = (client as { hcClient?: { httpClient?: unknown } } | null)?.hcClient?.httpClient;
  return typeof httpClient === 'object' && httpClient !== null ? (httpClient as UpstreamHttpClient) : undefined;
}

/**
 * Replace the upstream HTTP logger of a generated client.
 *
 * Returns `false` (after a warning) when the client does not expose the upstream HTTP client,
 * so the caller can see that failed requests may still be logged with their headers.
 */
export function sanitizeUpstreamHttpLogging(client: unknown, loggerName: string): boolean {
  const logger = getLogger(loggerName);
  const httpClient = findUpstreamHttpClient(client);
  if (!httpClient) {
    logger.warning(
      `Upstream HTTP logger was not found on the generated client (${loggerName}); `
      + 'failed requests may be logged by the upstream SDK with their headers',
    );
    return false;
  }
  httpClient._logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (message: unknown, error?: { status?: unknown; requestId?: unknown }) => {
      logger.error(`${String(message)} status=${error?.status} request_id=${error?.requestId}`);
    },
    setLevel: () => undefined,
    getLevel: () => 'error',
    setName: () => undefined,
  };
  return true;
}
