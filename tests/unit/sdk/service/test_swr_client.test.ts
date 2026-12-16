/**
 * Unit tests for the SWR client wiring to the generated SDK.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SwrClient } from '@huaweicloud/huaweicloud-sdk-swr/v2/SwrClient.js';

import { SWRClient } from 'agentarts-sdk/sdk/service/swr-client';

/** Stub `SwrClient.newBuilder()` with a chainable builder returning `mockInstance`. */
function stubSwrBuilder(mockInstance: any): void {
  const builder: any = {
    withCredential: vi.fn(() => builder),
    withRegion: vi.fn(() => builder),
    withOptions: vi.fn(() => builder),
    build: vi.fn(() => mockInstance),
  };
  vi.spyOn(SwrClient, 'newBuilder').mockReturnValue(builder);
}

beforeEach(() => {
  vi.stubEnv('HUAWEICLOUD_SDK_AK', 'test-ak');
  vi.stubEnv('HUAWEICLOUD_SDK_SK', 'test-sk');
  vi.stubEnv('HUAWEICLOUD_SDK_PROJECT_ID', 'test-project');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('SWRClient', () => {
  it('_getClient replaces the upstream HTTP logger of the built client', async () => {
    const instance: any = { hcClient: { httpClient: { _logger: 'upstream-logger' } } };
    stubSwrBuilder(instance);

    const client = new SWRClient('cn-north-4');
    await (client as any)._getClient();

    const logger = instance.hcClient.httpClient._logger;
    expect(logger).not.toBe('upstream-logger');
    const chunks: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(((...args: unknown[]) => {
      chunks.push(args.map(String).join(' '));
    }) as typeof console.error);
    try {
      logger.error('Some error found:', {
        status: 400,
        requestId: 'req-1',
        config: { headers: { Authorization: 'SDK-HMAC-SHA256 SECRET', 'X-Security-Token': 'TOKEN' } },
      });
    } finally {
      errorSpy.mockRestore();
    }

    const output = chunks.join('');
    expect(output).toContain('status=400');
    expect(output).toContain('request_id=req-1');
    expect(output).not.toContain('SECRET');
    expect(output).not.toContain('TOKEN');
  });
});
