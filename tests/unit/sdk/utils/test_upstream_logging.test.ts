/**
 * Unit tests for the upstream HTTP log sanitizer.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { sanitizeUpstreamHttpLogging } from 'agentarts-sdk/sdk/utils/upstream-logging';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('sanitizeUpstreamHttpLogging', () => {
  it('replaces the upstream logger with one that records the status and request id only', () => {
    vi.stubEnv('AGENTARTS_LOG_LEVEL', 'ERROR');
    const chunks: string[] = [];
    vi.spyOn(console, 'error').mockImplementation(((...args: unknown[]) => {
      chunks.push(args.map(String).join(' '));
    }) as typeof console.error);
    const httpClient = { _logger: 'upstream-logger' };

    expect(sanitizeUpstreamHttpLogging({ hcClient: { httpClient } }, 'test.upstream')).toBe(true);
    const logger = httpClient._logger as any;
    logger.debug('Request: GET https://example.com {"Authorization":"SECRET"}');
    logger.error('Some error found:', {
      status: 400,
      requestId: 'req-1',
      config: {
        headers: { Authorization: 'SDK-HMAC-SHA256 SECRET', 'X-Security-Token': 'TOKEN' },
        data: '{"env":"SECRET"}',
      },
    });

    const output = chunks.join('');
    expect(output).toContain('status=400');
    expect(output).toContain('request_id=req-1');
    expect(output).not.toContain('SECRET');
    expect(output).not.toContain('TOKEN');
  });

  it('warns and returns false when the upstream HTTP client is not exposed', () => {
    vi.stubEnv('AGENTARTS_LOG_LEVEL', 'WARNING');
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation(((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    }) as typeof console.warn);

    expect(sanitizeUpstreamHttpLogging({}, 'test.upstream')).toBe(false);
    expect(sanitizeUpstreamHttpLogging(undefined, 'test.upstream')).toBe(false);

    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('Upstream HTTP logger was not found');
  });
});
