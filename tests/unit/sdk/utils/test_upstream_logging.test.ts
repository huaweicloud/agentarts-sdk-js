/**
 * Unit tests for switching off the upstream SDK logging.
 *
 * Real generated clients run against a local HTTP stub, so the upstream logging code itself
 * is exercised; without the switch it prints the failing request with its headers.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { ListCoreRuntimesRequest } from '@huaweicloud/huaweicloud-sdk-agentarts';
import { BasicCredentials } from '@huaweicloud/huaweicloud-sdk-core';
import { Logger4jInstance } from '@huaweicloud/huaweicloud-sdk-core/logger/log4jLogger.js';

import { ControlPlaneClient } from 'agentarts-sdk/sdk/service/control-plane-client';

const AK = 'AK_PROBE';
const SK = 'SK_PROBE';
const TOKEN = 'TOKEN_PROBE';
const SECRETS = [AK, SK, TOKEN, 'Authorization', 'X-Security-Token'];

const originalEnv = { ...process.env };

function captureOutput(): { output: () => string; leaks: () => string[]; stop: () => void } {
  const chunks: string[] = [];
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write),
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write),
    ...(['log', 'error', 'warn', 'info', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(((...args: unknown[]) => {
        chunks.push(args.map(String).join(' '));
      }) as () => void)),
  ];
  return {
    output: () => chunks.join(''),
    leaks: () => SECRETS.filter((secret) => chunks.join('').includes(secret)),
    stop: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return typeof address === 'object' && address !== null ? address.port : 0;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function respond(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function levelName(): string {
  return String((Logger4jInstance.level as unknown as { levelStr: string }).levelStr);
}

beforeEach(() => {
  process.env.AGENTARTS_LOG_LEVEL = 'CRITICAL';
  delete process.env.HUAWEICLOUD_SDK_PROJECT_ID;
});

afterEach(() => {
  process.env = { ...originalEnv };
});

describe('upstream SDK logging', () => {
  it('does not log a failing request of the generated client', async () => {
    const server = createServer((_req, res) => {
      respond(res, 400, { error_code: 'AgentArts.400', error_msg: 'bad request' });
    });
    const port = await listen(server);
    const capture = captureOutput();
    try {
      const cp = new ControlPlaneClient({
        region: 'cn-north-4',
        endpoint: `http://127.0.0.1:${port}`,
        credential: new BasicCredentials().withAk(AK).withSk(SK).withSecurityToken(TOKEN).withProjectId('PROJ_PROBE'),
      });
      await expect(cp.getClient().listCoreRuntimes(new ListCoreRuntimesRequest())).rejects.toBeDefined();
    } finally {
      capture.stop();
      await close(server);
    }

    expect(capture.leaks()).toEqual([]);
    expect(capture.output()).not.toContain('Some error found');
  });

  it('turns the upstream logging off again after its level was restored', async () => {
    // A host application (or a second copy of core) may call log4js.configure(), which
    // restores the default level; the next client must switch it off again.
    const server = createServer((_req, res) => {
      respond(res, 400, { error_code: 'AgentArts.400', error_msg: 'bad request' });
    });
    const port = await listen(server);
    const options = {
      region: 'cn-north-4',
      endpoint: `http://127.0.0.1:${port}`,
      credential: new BasicCredentials().withAk(AK).withSk(SK).withSecurityToken(TOKEN).withProjectId('PROJ_PROBE'),
    };
    new ControlPlaneClient(options);
    expect(levelName()).toBe('OFF');
    Logger4jInstance.level = 'debug';

    const capture = captureOutput();
    try {
      const cp = new ControlPlaneClient(options);
      await expect(cp.getClient().listCoreRuntimes(new ListCoreRuntimesRequest())).rejects.toBeDefined();
    } finally {
      capture.stop();
      await close(server);
    }

    expect(levelName()).toBe('OFF');
    expect(capture.leaks()).toEqual([]);
    expect(capture.output()).not.toContain('Some error found');
  });

  it('does not log the project id lookup when no project id is configured', async () => {
    // Without a project id, core creates its own HTTP client to query IAM; that client must
    // not log the signed request either.
    const calls: string[] = [];
    const server = createServer((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      respond(res, 403, { error_code: 'IAM.403', error_msg: 'forbidden' });
    });
    const port = await listen(server);
    const capture = captureOutput();
    try {
      const credential = new BasicCredentials()
        .withAk(AK).withSk(SK).withSecurityToken(TOKEN)
        .withIamEndpoint(`http://127.0.0.1:${port}`);
      const cp = new ControlPlaneClient({ region: 'cn-north-4', endpoint: 'http://127.0.0.1:1', credential });
      await expect(cp.getClient().listCoreRuntimes(new ListCoreRuntimesRequest())).rejects.toBeDefined();
    } finally {
      capture.stop();
      await close(server);
    }

    expect(calls).toEqual(['GET /v3/projects?name=cn-north-4']);
    expect(capture.leaks()).toEqual([]);
    expect(capture.output()).not.toContain('Some error found');
  });
});
