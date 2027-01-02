/**
 * Unit tests for the SWR client wiring to the generated SDK.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SwrClient } from '@huaweicloud/huaweicloud-sdk-swr/v2/SwrClient.js';

import { SWRClient } from 'agentarts-sdk/sdk/service/swr-client';
import * as upstreamLogging from 'agentarts-sdk/sdk/utils/upstream-logging';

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
  it('_getClient switches off the upstream SDK logging', async () => {
    stubSwrBuilder({});
    const disableSpy = vi.spyOn(upstreamLogging, 'disableUpstreamLogging');

    const client = new SWRClient('cn-north-4');
    await (client as any)._getClient();

    expect(disableSpy).toHaveBeenCalledTimes(1);
  });
});
