/**
 * Unit tests for the memory space operations (management plane) after migrating
 * them to `ControlPlaneClient` (the generated `AgentArtsClient`).
 *
 * The generated client is faked through `ControlPlaneClient.getClient()`, so no
 * network or credentials are used; `invoke` simply runs the call. Assertions
 * cover the `SpaceResult`/`SpaceListResult` return values, the legacy
 * `MemoryAPIException` error text and the generated request fields (the payload
 * the legacy client sent). Data-plane memory operations are out of scope here.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createSpace,
  deleteSpace,
  getSpace,
  listSpaces,
  updateSpace,
} from 'agentarts-sdk/toolkit/operations/memory/space';

const controlPlaneMocks = vi.hoisted(() => ({
  client: {} as Record<string, any>,
  ControlPlaneClient: null as any,
}));

vi.mock('agentarts-sdk/sdk/service/control-plane-client', () => {
  controlPlaneMocks.ControlPlaneClient = vi.fn(function () {
    return {
      getClient: () => controlPlaneMocks.client,
      invoke: (_operation: string, call: () => Promise<any>) => call(),
    };
  });
  (controlPlaneMocks.ControlPlaneClient as any).create = vi.fn(async (options: any) =>
    new controlPlaneMocks.ControlPlaneClient(options));
  return { ControlPlaneClient: controlPlaneMocks.ControlPlaneClient };
});

const REGION = 'cn-southwest-2';

/** Space payload as the service returns it (flat, plus the transport status). */
function spaceResponse(init: Record<string, any> = {}): Record<string, any> {
  return {
    id: 'sp-1',
    name: 'n',
    status: 'ACTIVE',
    message_ttl_hours: 168,
    memory_extract_enabled: false,
    ...init,
    httpStatusCode: 200,
  };
}

/** Service-side failure as raised by the generated client. */
function serviceError(status: number, errorCode: string, errorMsg: string): Error {
  return Object.assign(new Error(errorMsg), {
    name: 'ClientRequestException',
    httpStatusCode: status,
    errorCode,
    errorMsg,
  });
}

/** JSON body the generated client would send for the last call of `method`. */
function sentBody(method: string): Record<string, any> {
  const request = controlPlaneMocks.client[method].mock.calls[0]![0];
  return JSON.parse(JSON.stringify(request.body));
}

beforeEach(() => {
  controlPlaneMocks.client = {
    createCoreSpaceApiKey: vi.fn().mockResolvedValue({
      id: 'key-1',
      api_key: 'secret',
      httpStatusCode: 200,
    }),
    createCoreSpace: vi.fn().mockResolvedValue(spaceResponse()),
    showCoreSpace: vi.fn().mockResolvedValue(spaceResponse()),
    listCoreSpaces: vi.fn().mockResolvedValue({
      spaces: [spaceResponse()],
      total: 1,
      httpStatusCode: 200,
    }),
    updateCoreSpace: vi.fn().mockResolvedValue(spaceResponse()), 
    deleteCoreSpace: vi.fn().mockResolvedValue({ httpStatusCode: 204 }),
  };
});

describe('createSpace', () => {
  it('mints the key, binds it and injects it into the result', async () => {
    const result = await createSpace('n', { region: REGION });

    expect(result.success).toBe(true);
    expect(result.spaceId).toBe('sp-1');
    expect(result.space!['id']).toBe('sp-1');
    expect(result.space!['status']).toBe('ACTIVE');
    // The plaintext key and its id are injected exactly as the legacy client did.
    expect(result.space!['api_key']).toBe('secret');
    expect(result.space!['api_key_id']).toBe('key-1');
    expect(controlPlaneMocks.client.createCoreSpaceApiKey).toHaveBeenCalledTimes(1);
  });

  it('sends the legacy create payload', async () => {
    await createSpace('n', {
      region: REGION,
      description: 'demo',
      memoryExtractIdleSeconds: 60,
      memoryStrategiesBuiltin: ['semantic'],
      tags: [{ key: 'k', value: 'v' }],
    });

    expect(sentBody('createCoreSpace')).toEqual({
      name: 'n',
      description: 'demo',
      message_ttl_hours: 168,
      memory_extract_idle_seconds: 60,
      memory_strategies_builtin: ['semantic'],
      tags: [{ key: 'k', value: 'v' }],
      network_access: { public_access_enable: true },
      api_key_id: 'key-1',
    });
  });

  it('sends the private network access configuration', async () => {
    await createSpace('n', {
      region: REGION,
      publicAccessEnable: false,
      privateVpcId: 'vpc-1',
      privateSubnetId: 'subnet-1',
    });

    expect(sentBody('createCoreSpace')['network_access']).toEqual({
      public_access_enable: false,
      private_access_config: { enable: true, vpc_id: 'vpc-1', subnet_id: 'subnet-1' },
    });
  });

  it('translates the service error to the legacy MemoryAPIException text', async () => {
    controlPlaneMocks.client.createCoreSpaceApiKey.mockRejectedValue(
      serviceError(400, 'AGENTARTS.0001', 'bad request'),
    );

    const result = await createSpace('n', { region: REGION });

    expect(result.success).toBe(false);
    expect(result.spaceId).toBeNull();
    expect(result.error).toBe('[AGENTARTS.0001] HTTP 400: bad request');
  });

  it('translates a transport error to NETWORK_ERROR', async () => {
    controlPlaneMocks.client.createCoreSpaceApiKey.mockRejectedValue(new Error('socket hang up'));

    const result = await createSpace('n', { region: REGION });

    expect(result.success).toBe(false);
    expect(result.error).toContain('NETWORK_ERROR');
    expect(result.error).toContain('socket hang up');
  });
});

describe('getSpace', () => {
  it('returns the space details', async () => {
    const result = await getSpace('sp-1', { region: REGION });

    expect(result.success).toBe(true);
    expect(result.spaceId).toBe('sp-1');
    expect(result.space!['id']).toBe('sp-1');
    const request = controlPlaneMocks.client.showCoreSpace.mock.calls[0]![0];
    expect(request.spaceId).toBe('sp-1');
  });

  it('reports a failure without raising', async () => {
    controlPlaneMocks.client.showCoreSpace.mockRejectedValue(
      serviceError(404, 'AgentArts.02000100', 'Resource not found.'),
    );

    const result = await getSpace('sp-1', { region: REGION });

    expect(result.success).toBe(false);
    expect(result.error).toBe('[AgentArts.02000100] HTTP 404: Resource not found.');
  });
});

describe('listSpaces', () => {
  it('returns the spaces and the total', async () => {
    const result = await listSpaces({ region: REGION, limit: 5, offset: 1 });

    expect(result.success).toBe(true);
    expect(result.total).toBe(1);
    expect(result.spaces).toHaveLength(1);
    expect(result.spaces[0]!['id']).toBe('sp-1');
    const request = controlPlaneMocks.client.listCoreSpaces.mock.calls[0]![0];
    expect(request.limit).toBe(5);
    expect(request.offset).toBe(1);
  });

  it('returns an empty list when the response carries none', async () => {
    controlPlaneMocks.client.listCoreSpaces.mockResolvedValue({ httpStatusCode: 200 });

    const result = await listSpaces({ region: REGION });

    expect(result.success).toBe(true);
    expect(result.spaces).toEqual([]);
    expect(result.total).toBe(0);
  });
});

describe('updateSpace', () => {
  it('sends only the provided fields and returns the space', async () => {
    const result = await updateSpace('sp-1', {
      region: REGION,
      name: 'renamed',
      enableMemoryExtract: false,
      messageTtlHours: 24,
    });

    expect(result.success).toBe(true);
    const request = controlPlaneMocks.client.updateCoreSpace.mock.calls[0]![0];
    expect(request.spaceId).toBe('sp-1');
    expect(sentBody('updateCoreSpace')).toEqual({
      name: 'renamed',
      message_ttl_hours: 24,
      memory_extract_enabled: false,
    });
  });
});

describe('deleteSpace', () => {
  it('deletes the space', async () => {
    const result = await deleteSpace('sp-1', { region: REGION });

    expect(result.success).toBe(true);
    const request = controlPlaneMocks.client.deleteCoreSpace.mock.calls[0]![0];
    expect(request.spaceId).toBe('sp-1');
  });
});

describe('control plane construction', () => {
  it('passes the region and the SSL setting', async () => {
    await getSpace('sp-1', { region: REGION, skipSslVerification: true });

    expect(controlPlaneMocks.ControlPlaneClient).toHaveBeenCalledWith({
      region: REGION,
      ignoreSslVerification: true,
    });
  });
});