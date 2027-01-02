/**
 * Unit tests for the management-plane raw channel (`ControlPlaneClient`).
 *
 * The generated client is injected, so no network or credentials are used. Retry semantics mirror
 * the Java/Python clients: connection/timeout failures are retried, service-side errors are final.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { AgentArtsClient, ListCoreRuntimesRequest } from '@huaweicloud/huaweicloud-sdk-agentarts';
import { BasicCredentials, Region } from '@huaweicloud/huaweicloud-sdk-core';

import { ControlPlaneClient } from 'agentarts-sdk/sdk/service/control-plane-client';

const FAKE_CLIENT = {} as unknown as AgentArtsClient;

const probeCredential = () => new BasicCredentials()
  .withAk('AK_PROBE').withSk('SK_PROBE').withSecurityToken('TOKEN_PROBE').withProjectId('PROJ');

const originalEnv = { ...process.env };

beforeEach(() => {
  process.env.AGENTARTS_LOG_LEVEL = 'CRITICAL';
  delete process.env.HUAWEICLOUD_SDK_REGION;
  delete process.env.HUAWEICLOUD_REGION;
  delete process.env.OS_REGION_NAME;
  delete process.env.AGENTARTS_CONTROL_ENDPOINT;
});

afterEach(() => {
  process.env = { ...originalEnv };
});

describe('ControlPlaneClient construction', () => {
  it('resolves region and endpoint from the environment', () => {
    process.env.HUAWEICLOUD_SDK_REGION = 'cn-north-4';
    process.env.AGENTARTS_CONTROL_ENDPOINT = 'agentarts.example.com';

    const cp = new ControlPlaneClient({ client: FAKE_CLIENT });

    expect(cp.region).toBe('cn-north-4');
    expect(cp.endpoint).toBe('https://agentarts.example.com');
    expect(cp.timeoutSeconds).toBe(30);
    expect(cp.retryTimes).toBe(0);
    expect(cp.getClient()).toBe(FAKE_CLIENT);
  });

  it('honours explicit region/endpoint/timeout/retry options', () => {
    const cp = new ControlPlaneClient({
      region: 'cn-southwest-2',
      endpoint: 'https://custom.example.com',
      timeoutSeconds: 5,
      retryTimes: 2,
      ignoreSslVerification: true,
      client: FAKE_CLIENT,
    });

    expect(cp.region).toBe('cn-southwest-2');
    expect(cp.endpoint).toBe('https://custom.example.com');
    expect(cp.timeoutSeconds).toBe(5);
    expect(cp.retryTimes).toBe(2);
  });

  it('rejects invalid timeout and retry values', () => {
    expect(() => new ControlPlaneClient({ client: FAKE_CLIENT, timeoutSeconds: 0 })).toThrow(/timeoutSeconds/);
    expect(() => new ControlPlaneClient({ client: FAKE_CLIENT, retryTimes: -1 })).toThrow(/retryTimes/);
    expect(() => new ControlPlaneClient({ client: FAKE_CLIENT, retryTimes: 31 })).toThrow(/retryTimes/);
  });
});

describe('ControlPlaneClient real builder', () => {
  it('signs and sends through the generated client', async () => {
    let requestedPath = '';
    let authorization = '';
    const server = createServer((req, res) => {
      requestedPath = req.url ?? '';
      authorization = String(req.headers.authorization ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ total: 0, items: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    try {
      const cp = new ControlPlaneClient({
        region: 'cn-north-4',
        endpoint: `http://127.0.0.1:${port}`,
        credential: new BasicCredentials()
          .withAk('unit-test-ak').withSk('unit-test-sk').withProjectId('unit-test-project'),
      });
      const response = await cp.getClient().listCoreRuntimes(new ListCoreRuntimesRequest());
      expect(response.total).toBe(0);
      expect(requestedPath).toContain('/v1/core/runtimes');
      expect(authorization).toContain('SDK-HMAC-SHA256');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it.each([
    ['self-built', (endpoint: string) => new ControlPlaneClient({
      region: 'cn-north-4',
      endpoint,
      credential: probeCredential(),
    })],
    ['pre-built', (endpoint: string) => new ControlPlaneClient({
      region: 'cn-north-4',
      endpoint,
      client: AgentArtsClient.newBuilder()
        .withRegion(new Region('cn-north-4', endpoint))
        .withCredential(probeCredential())
        .build(),
    })],
  ])('does not log request headers or bodies on service errors (%s client)', async (_label, build) => {
    const server = createServer((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error_code: 'AgentArts.400', error_msg: 'bad request' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const chunks: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    try {
      const cp = build(`http://127.0.0.1:${port}`);
      await expect(cp.getClient().listCoreRuntimes(new ListCoreRuntimesRequest()))
        .rejects.toBeDefined();
    } finally {
      writeSpy.mockRestore();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }

    const output = chunks.join('');
    expect(output).not.toContain('AK_PROBE');
    expect(output).not.toContain('SK_PROBE');
    expect(output).not.toContain('TOKEN_PROBE');
    expect(output).not.toContain('Authorization');
    expect(output).not.toContain('X-Security-Token');
  });
});

describe('ControlPlaneClient.invoke', () => {
  it('retries connection failures until success', async () => {
    const cp = new ControlPlaneClient({ client: FAKE_CLIENT, retryTimes: 2 });
    let calls = 0;

    const result = await cp.invoke('ListCoreRuntimes', async () => {
      calls += 1;
      if (calls < 3) {
        throw new Error('socket hang up');
      }
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(calls).toBe(3);
  });

  it('does not retry service-side errors', async () => {
    const cp = new ControlPlaneClient({ client: FAKE_CLIENT, retryTimes: 3 });
    let calls = 0;
    const serviceError = Object.assign(new Error('bad request'), {
      httpStatusCode: 400,
      requestId: 'req-1',
    });

    await expect(cp.invoke('ListCoreRuntimes', async () => {
      calls += 1;
      throw serviceError;
    })).rejects.toBe(serviceError);
    expect(calls).toBe(1);
  });

  it('throws after exhausting the retry budget', async () => {
    const cp = new ControlPlaneClient({ client: FAKE_CLIENT, retryTimes: 1 });
    let calls = 0;
    const error = new Error('timeout of 30000ms exceeded');

    await expect(cp.invoke('ShowCoreRuntime', async () => {
      calls += 1;
      throw error;
    })).rejects.toBe(error);
    expect(calls).toBe(2);
  });

  it('retries wrapped connection errors identified by errno text', async () => {
    const cp = new ControlPlaneClient({ client: FAKE_CLIENT, retryTimes: 2 });
    let calls = 0;

    const result = await cp.invoke('ShowCoreRuntime', async () => {
      calls += 1;
      if (calls < 3) {
        throw new Error('connect ECONNREFUSED 127.0.0.1:1');
      }
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(calls).toBe(3);
  });

  it('does not retry non-network errors without an HTTP status', async () => {
    const cp = new ControlPlaneClient({ client: FAKE_CLIENT, retryTimes: 3 });
    let calls = 0;
    const error = new TypeError('Cannot read properties of undefined');

    await expect(cp.invoke('ShowCoreRuntime', async () => {
      calls += 1;
      throw error;
    })).rejects.toBe(error);
    expect(calls).toBe(1);
  });
});