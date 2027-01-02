/**
 * Unit tests for the Gateway CLI commands after migrating the management plane
 * to `ControlPlaneClient` (the generated `AgentArtsClient`).
 *
 * Mock strategy:
 * - `typer.testing.CliRunner` → `createGatewayCommand()` +
 *   `program.parseAsync(args, { from: "user" })` (never exits the process);
 * - the generated client is faked through `ControlPlaneClient.getClient()`, so
 *   no network or credentials are used; `invoke` simply runs the call so the
 *   retry/diagnostics wrapper stays out of the assertions;
 * - `IAMClient` is mocked (the gateway create agency bootstrap);
 * - `runner.invoke(..., input="y"/"n")` → `vi.mock("node:readline/promises")`
 *   whose `question()` resolves the canned answer (the delete confirmation);
 * - `result.output` → the toolkit console `print`/`printPanel` spies.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ClientRequestException } from '@huaweicloud/huaweicloud-sdk-core/exception/ClientRequestException.js';

import {
  createGatewayCommand,
  formatOutput,
  parseJson,
} from 'agentarts-sdk/toolkit/cli/gateway/gateway';
import { console as toolkitConsole } from 'agentarts-sdk/toolkit/utils/console';

/** Canned answer returned by the mocked readline question. */
const readlineMocks = vi.hoisted(() => ({ answer: 'n' }));

vi.mock('node:readline/promises', () => ({
  createInterface: () => ({
    question: () => Promise.resolve(readlineMocks.answer),
    close: () => undefined,
  }),
}));

/** Fake generated client and clients returned by the mocked constructors. */
const controlPlaneMocks = vi.hoisted(() => ({
  client: {} as Record<string, any>,
  iam: {} as Record<string, any>,
  ControlPlaneClient: null as any,
  IAMClient: null as any,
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

vi.mock('agentarts-sdk/sdk/service/iam-client', () => {
  controlPlaneMocks.IAMClient = vi.fn(function () {
    return controlPlaneMocks.iam;
  });
  return { IAMClient: controlPlaneMocks.IAMClient };
});

/** Successful generated-client response (parsed JSON + transport status). */
function okResponse(data: Record<string, any> = {}): Record<string, any> {
  return { ...data, httpStatusCode: 200 };
}

/** Service-side failure as raised by the generated client. */
function serviceError(status: number, errorCode: string, errorMsg: string): Error {
  return Object.assign(new Error(errorMsg), {
    name: 'ServiceResponseException',
    httpStatusCode: status,
    errorCode,
    errorMsg,
  });
}

let output: string[];

beforeEach(() => {
  output = [];
  vi.spyOn(toolkitConsole, 'print').mockImplementation((message = '') => {
    output.push(String(message));
  });
  vi.spyOn(toolkitConsole, 'printPanel').mockImplementation(() => undefined);

  controlPlaneMocks.iam = {
    createAgencyWithPolicy: vi.fn().mockResolvedValue({}),
  };
  controlPlaneMocks.client = {
    createCoreGateway: vi.fn().mockResolvedValue(okResponse({ gateway_id: 'test-id' })),
    updateCoreGateway: vi.fn().mockResolvedValue(okResponse({ gateway_id: 'test-id' })),
    deleteCoreGateway: vi.fn().mockResolvedValue(okResponse()),
    showCoreGateway: vi.fn().mockResolvedValue(okResponse({ gateway_id: 'test-id' })),
    listCoreGateways: vi.fn().mockResolvedValue(okResponse({ total: 0, gateways: [] })),
    createCoreGatewayTarget: vi.fn().mockResolvedValue(okResponse({ target_id: 'test-target-id' })),
    updateCoreGatewayTarget: vi.fn().mockResolvedValue(okResponse({ target_id: 'test-target-id' })),
    deleteCoreGatewayTarget: vi.fn().mockResolvedValue(okResponse()),
    showCoreGatewayTarget: vi.fn().mockResolvedValue(okResponse({ target_id: 'test-target-id' })),
    listCoreGatewayTargets: vi.fn().mockResolvedValue(okResponse({ total: 0, targets: [] })),
  };
  readlineMocks.answer = 'n';
});

/** Run `agentarts gateway <args>` and return the captured output. */
async function runGateway(args: string[]): Promise<string> {
  const gateway = createGatewayCommand();
  process.exitCode = 0;
  await gateway.parseAsync(args, { from: 'user' });
  return output.join('\n');
}

describe('parseJson', () => {
  it('parses valid JSON', () => {
    expect(parseJson('{"key": "value"}')).toEqual({ key: 'value' });
  });

  it('raises for invalid JSON', () => {
    expect(() => parseJson('{"key": "value"')).toThrow('Invalid JSON format');
  });

  it('returns null for an empty string', () => {
    expect(parseJson('')).toBeNull();
  });

  it('returns null for null', () => {
    expect(parseJson(null)).toBeNull();
  });
});

describe('formatOutput', () => {
  it('formats JSON-serializable data', () => {
    const result = formatOutput({ key: 'value' });

    expect(typeof result).toBe('string');
    expect(result).toContain('key');
    expect(result).toContain('value');
  });

  it('falls back to the string form of non-serializable data', () => {
    // Python's `json.dumps` raises for such objects; the port's
    // `JSON.stringify` raises for a circular structure and then uses `String()`.
    class NonSerializable {
      self?: NonSerializable;

      toString(): string {
        return 'NonSerializable object';
      }
    }
    const data = new NonSerializable();
    data.self = data;

    const result = formatOutput(data);

    expect(typeof result).toBe('string');
    expect(result).toContain('NonSerializable object');
  });
});

describe('create', () => {
  it('creates a gateway', async () => {
    const result = await runGateway(['create', '--name', 'test-gateway']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(controlPlaneMocks.client.createCoreGateway).toHaveBeenCalledTimes(1);
    expect(result).toContain('Gateway created successfully');
  });

  it('sends the legacy payload with the documented defaults', async () => {
    await runGateway([
      'create',
      '--name',
      'test-gateway',
      '--description',
      'A gateway',
      '--protocol-configuration',
      '{"mcp": {"search_configuration": {}}}',
      '--tags',
      '[{"key": "k", "value": "v"}]',
    ]);

    const request = controlPlaneMocks.client.createCoreGateway.mock.calls[0]![0];
    const body = request.body;
    expect(body.name).toBe('test-gateway');
    expect(body.description).toBe('A gateway');
    expect(body.protocolType).toBe('mcp');
    expect(body.authorizerType).toBe('iam');
    expect(body.agencyName).toBe('AgentArtsCoreGateway');
    expect(body.protocolConfiguration).toEqual({ mcp: { search_configuration: {} } });
    expect(body.logDeliveryConfiguration).toEqual({ enabled: false });
    expect(body.outboundNetworkConfiguration).toEqual({ network_mode: 'public' });
    expect(body.tags).toEqual([{ key: 'k', value: 'v' }]);
    // Generated extras stay unset and are therefore not serialized.
    expect(JSON.parse(JSON.stringify(body))).not.toHaveProperty('agent_gateway_id');
    expect(JSON.parse(JSON.stringify(body))).not.toHaveProperty('is_check_permission');
  });

  it('omits optional JSON fields instead of sending null', async () => {
    await runGateway(['create', '--name', 'test-gateway']);

    const request = controlPlaneMocks.client.createCoreGateway.mock.calls[0]![0];
    const wire = JSON.parse(JSON.stringify(request.body));
    expect(wire).not.toHaveProperty('authorizer_configuration');
    expect(wire).not.toHaveProperty('protocol_configuration');
    expect(wire).not.toHaveProperty('tags');
  });

  it('generates a gateway name when none is given', async () => {
    await runGateway(['create']);

    const request = controlPlaneMocks.client.createCoreGateway.mock.calls[0]![0];
    expect(request.body.name).toMatch(/^gateway-.{8}$/);
  });

  it('bootstraps the agency through IAM when --agency-name is omitted', async () => {
    await runGateway(['create', '--name', 'test-gateway']);

    expect(controlPlaneMocks.iam.createAgencyWithPolicy).toHaveBeenCalledWith(
      'AgentArtsCoreGateway',
      expect.any(String),
      'AgentArtsCoreGatewayIdentityAgencyPolicy',
    );
  });

  it('fails when the agency exists but its policy cannot be confirmed', async () => {
    controlPlaneMocks.iam.createAgencyWithPolicy.mockRejectedValueOnce(
      new Error("Agency 'AgentArtsCoreGateway' already exists but cannot be found in list"),
    );

    const result = await runGateway(['create', '--name', 'test-gateway']);

    expect(process.exitCode).not.toBe(0);
    expect(result).toContain('Failed to create agency with policy');
    expect(controlPlaneMocks.client.createCoreGateway).not.toHaveBeenCalled();
  });

  it('fails when IAM reports a bare 409 and the policy attachment is unconfirmed', async () => {
    // Shape produced by the generated SDK: the status is a property and the message has no "409".
    controlPlaneMocks.iam.createAgencyWithPolicy.mockRejectedValueOnce(
      new ClientRequestException(409, 'The agency already exists.', 'IAM.1003', 'req-1', undefined),
    );

    const result = await runGateway(['create', '--name', 'test-gateway']);

    expect(process.exitCode).not.toBe(0);
    expect(result).toContain('Failed to create agency with policy');
    expect(controlPlaneMocks.client.createCoreGateway).not.toHaveBeenCalled();
  });

  it('skips the agency bootstrap when --agency-name is given', async () => {
    await runGateway(['create', '--name', 'test-gateway', '--agency-name', 'my-agency']);

    expect(controlPlaneMocks.iam.createAgencyWithPolicy).not.toHaveBeenCalled();
    const request = controlPlaneMocks.client.createCoreGateway.mock.calls[0]![0];
    expect(request.body.agencyName).toBe('my-agency');
  });

  it('reports invalid JSON', async () => {
    const result = await runGateway([
      'create',
      '--name',
      'test-gateway',
      '--protocol-configuration',
      '{"invalid json',
    ]);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Invalid JSON format');
  });

  it('reports a service error response', async () => {
    controlPlaneMocks.client.createCoreGateway.mockRejectedValue(
      serviceError(400, '400', 'Bad request'),
    );

    const result = await runGateway(['create', '--name', 'test-gateway']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Error creating gateway');
    expect(result).toContain('Bad request');
  });

  it('reports a transport error', async () => {
    controlPlaneMocks.client.createCoreGateway.mockRejectedValue(
      new Error('socket hang up'),
    );

    const result = await runGateway(['create', '--name', 'test-gateway']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Error creating gateway');
    expect(result).toContain('Request error');
  });

  it('reports an unexpected error', async () => {
    controlPlaneMocks.client.createCoreGateway.mockRejectedValue(new Error('Unexpected error'));

    const result = await runGateway(['create', '--name', 'test-gateway']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Unexpected error');
  });

  it('builds the control plane with SSL verification enabled', async () => {
    await runGateway(['create', '--name', 'test-gateway']);

    expect(controlPlaneMocks.ControlPlaneClient).toHaveBeenCalledWith({
      ignoreSslVerification: false,
    });
  });

  it('builds the control plane with SSL verification skipped', async () => {
    await runGateway(['create', '--name', 'test-gateway', '--skip-ssl-verification']);

    expect(controlPlaneMocks.ControlPlaneClient).toHaveBeenCalledWith({
      ignoreSslVerification: true,
    });
  });
});

describe('update', () => {
  it('updates a gateway', async () => {
    const result = await runGateway(['update', 'test-id', '--description', 'Updated']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(controlPlaneMocks.client.updateCoreGateway).toHaveBeenCalledTimes(1);

    const request = controlPlaneMocks.client.updateCoreGateway.mock.calls[0]![0];
    expect(request.gatewayId).toBe('test-id');
    expect(request.body.description).toBe('Updated');
    expect(result).toContain('Gateway updated successfully');
  });

  it('requires at least one update field', async () => {
    const result = await runGateway(['update', 'test-id']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('At least one parameter must be provided for update');
    expect(controlPlaneMocks.client.updateCoreGateway).not.toHaveBeenCalled();
  });

  it('reports invalid JSON', async () => {
    const result = await runGateway([
      'update',
      'test-id',
      '--protocol-configuration',
      '{"invalid json',
    ]);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Invalid JSON format');
  });

  it('reports a service error response', async () => {
    controlPlaneMocks.client.updateCoreGateway.mockRejectedValue(
      serviceError(404, 'AgentArts.02000100', 'Resource not found.'),
    );

    const result = await runGateway(['update', 'test-id', '--description', 'Updated']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Error updating gateway');
    expect(result).toContain('Resource not found.');
  });
});

describe('delete', () => {
  it('cancels the deletion', async () => {
    readlineMocks.answer = 'n';

    const result = await runGateway(['delete', 'test-id']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(result).toContain('Deletion cancelled');
    expect(controlPlaneMocks.client.deleteCoreGateway).not.toHaveBeenCalled();
  });

  it('deletes the gateway when confirmed', async () => {
    readlineMocks.answer = 'y';

    const result = await runGateway(['delete', 'test-id']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(controlPlaneMocks.client.deleteCoreGateway).toHaveBeenCalledTimes(1);
    const request = controlPlaneMocks.client.deleteCoreGateway.mock.calls[0]![0];
    expect(request.gatewayId).toBe('test-id');
    expect(result).toContain('Gateway deleted successfully');
  });

  it('reports an unexpected error', async () => {
    readlineMocks.answer = 'y';
    controlPlaneMocks.client.deleteCoreGateway.mockRejectedValue(new Error('Unexpected error'));

    const result = await runGateway(['delete', 'test-id']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Unexpected error');
  });
});

describe('get', () => {
  it('gets a gateway', async () => {
    const result = await runGateway(['get', 'test-id']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(controlPlaneMocks.client.showCoreGateway).toHaveBeenCalledTimes(1);
    expect(result).toContain('Gateway details');
  });

  it('prints the response body without the transport status', async () => {
    controlPlaneMocks.client.showCoreGateway.mockResolvedValue(
      okResponse({ gateway_id: 'test-id', name: 'gateway' }),
    );

    const result = await runGateway(['get', 'test-id']);

    expect(result).toContain('"gateway_id": "test-id"');
    expect(result).not.toContain('httpStatusCode');
  });

  it('reports an error response with error fields', async () => {
    controlPlaneMocks.client.showCoreGateway.mockRejectedValue(
      serviceError(400, '400', 'Bad request'),
    );

    const result = await runGateway(['get', 'test-id']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Error getting gateway');
    expect(result).toContain('400');
    expect(result).toContain('Bad request');
  });

  it('reports an unexpected error', async () => {
    controlPlaneMocks.client.showCoreGateway.mockRejectedValue(new Error('Unexpected error'));

    const result = await runGateway(['get', 'test-id']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Unexpected error');
  });
});

describe('list', () => {
  it('lists the gateways', async () => {
    const result = await runGateway(['list']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(controlPlaneMocks.client.listCoreGateways).toHaveBeenCalledTimes(1);
    expect(result).toContain('Total gateways');
  });

  it('passes the filters as generated request fields', async () => {
    controlPlaneMocks.client.listCoreGateways.mockResolvedValue(
      okResponse({ total: 1, gateways: [{ name: 'test' }] }),
    );

    await runGateway([
      'list',
      '--name',
      'test',
      '--limit',
      '10',
      '--offset',
      '0',
      '--tag-key-exists',
      'key1,key2',
    ]);

    const request = controlPlaneMocks.client.listCoreGateways.mock.calls[0]![0];
    expect(request.name).toBe('test');
    expect(request.limit).toBe(10);
    expect(request.offset).toBe(0);
    expect(request.tagKeyExists).toEqual(['key1', 'key2']);
    // Unset filters are not serialized as empty query parameters.
    expect(JSON.parse(JSON.stringify(request))).not.toHaveProperty('status');
    expect(JSON.parse(JSON.stringify(request))).not.toHaveProperty('gateway_id');
  });

  it('rejects a negative offset', async () => {
    const result = await runGateway(['list', '--offset', '-1']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Offset must be greater than or equal to 0');
  });

  it('rejects a limit of zero', async () => {
    const result = await runGateway(['list', '--limit', '0']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Limit must be greater than 0');
  });

  it('rejects an offset above the maximum', async () => {
    const result = await runGateway(['list', '--offset', '100001']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Offset must be less than or equal to 100000');
  });

  it('rejects a limit above the maximum', async () => {
    const result = await runGateway(['list', '--limit', '101']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Limit must be less than or equal to 100');
  });

  it('reports an unexpected error', async () => {
    controlPlaneMocks.client.listCoreGateways.mockRejectedValue(new Error('Unexpected error'));

    const result = await runGateway(['list']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Unexpected error');
  });
});

describe('create-target', () => {
  it('creates a gateway target', async () => {
    const result = await runGateway([
      'create-target',
      'test-gateway-id',
      '--target-configuration',
      '{"type": "http"}',
    ]);

    expect(process.exitCode ?? 0).toBe(0);
    expect(controlPlaneMocks.client.createCoreGatewayTarget).toHaveBeenCalledTimes(1);

    const request = controlPlaneMocks.client.createCoreGatewayTarget.mock.calls[0]![0];
    expect(request.gatewayId).toBe('test-gateway-id');
    expect(request.body.targetConfiguration).toEqual({ type: 'http' });
    expect(request.body.credentialProviderConfiguration).toEqual({
      credential_provider_type: 'none',
    });
    expect(request.body.name).toMatch(/^target-.{8}$/);
    expect(result).toContain('Target created successfully');
  });

  it('reports invalid JSON', async () => {
    const result = await runGateway([
      'create-target',
      'test-gateway-id',
      '--target-configuration',
      '{"invalid json',
    ]);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Invalid JSON format');
  });

  it('reports an unexpected error', async () => {
    controlPlaneMocks.client.createCoreGatewayTarget.mockRejectedValue(
      new Error('Unexpected error'),
    );

    const result = await runGateway([
      'create-target',
      'test-gateway-id',
      '--target-configuration',
      '{"type": "http"}',
    ]);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Unexpected error');
  });
});

describe('update-target', () => {
  it('updates a gateway target', async () => {
    const result = await runGateway([
      'update-target',
      'test-gateway-id',
      'test-target-id',
      '--name',
      'updated-target',
    ]);

    expect(process.exitCode ?? 0).toBe(0);
    expect(controlPlaneMocks.client.updateCoreGatewayTarget).toHaveBeenCalledTimes(1);

    const request = controlPlaneMocks.client.updateCoreGatewayTarget.mock.calls[0]![0];
    expect(request.gatewayId).toBe('test-gateway-id');
    expect(request.targetId).toBe('test-target-id');
    expect(request.body.name).toBe('updated-target');
    expect(result).toContain('Target updated successfully');
  });

  it('requires at least one update field', async () => {
    const result = await runGateway(['update-target', 'test-gateway-id', 'test-target-id']);

    expect(result).toContain('At least one parameter must be provided for update');
    expect(controlPlaneMocks.client.updateCoreGatewayTarget).not.toHaveBeenCalled();
  });

  it('reports invalid JSON', async () => {
    const result = await runGateway([
      'update-target',
      'test-gateway-id',
      'test-target-id',
      '--target-configuration',
      '{"invalid json',
    ]);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Invalid JSON format');
  });

  it('reports an unexpected error', async () => {
    controlPlaneMocks.client.updateCoreGatewayTarget.mockRejectedValue(
      new Error('Unexpected error'),
    );

    const result = await runGateway([
      'update-target',
      'test-gateway-id',
      'test-target-id',
      '--name',
      'updated-target',
    ]);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Unexpected error');
  });
});

describe('delete-target', () => {
  it('cancels the deletion', async () => {
    readlineMocks.answer = 'n';

    const result = await runGateway(['delete-target', 'test-gateway-id', 'test-target-id']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(result).toContain('Deletion cancelled');
    expect(controlPlaneMocks.client.deleteCoreGatewayTarget).not.toHaveBeenCalled();
  });

  it('deletes the target when confirmed', async () => {
    readlineMocks.answer = 'y';

    const result = await runGateway(['delete-target', 'test-gateway-id', 'test-target-id']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(controlPlaneMocks.client.deleteCoreGatewayTarget).toHaveBeenCalledTimes(1);
    const request = controlPlaneMocks.client.deleteCoreGatewayTarget.mock.calls[0]![0];
    expect(request.gatewayId).toBe('test-gateway-id');
    expect(request.targetId).toBe('test-target-id');
    expect(result).toContain('Target deleted successfully');
  });

  it('reports an unexpected error', async () => {
    readlineMocks.answer = 'y';
    controlPlaneMocks.client.deleteCoreGatewayTarget.mockRejectedValue(
      new Error('Unexpected error'),
    );

    const result = await runGateway(['delete-target', 'test-gateway-id', 'test-target-id']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Unexpected error');
  });
});

describe('get-target', () => {
  it('gets a gateway target', async () => {
    const result = await runGateway(['get-target', 'test-gateway-id', 'test-target-id']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(controlPlaneMocks.client.showCoreGatewayTarget).toHaveBeenCalledTimes(1);
    const request = controlPlaneMocks.client.showCoreGatewayTarget.mock.calls[0]![0];
    expect(request.gatewayId).toBe('test-gateway-id');
    expect(request.targetId).toBe('test-target-id');
    expect(result).toContain('Target details');
  });

  it('reports an unexpected error', async () => {
    controlPlaneMocks.client.showCoreGatewayTarget.mockRejectedValue(new Error('Unexpected error'));

    const result = await runGateway(['get-target', 'test-gateway-id', 'test-target-id']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Unexpected error');
  });
});

describe('list-targets', () => {
  it('lists the gateway targets', async () => {
    const result = await runGateway(['list-targets', 'test-gateway-id']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(controlPlaneMocks.client.listCoreGatewayTargets).toHaveBeenCalledTimes(1);
    const request = controlPlaneMocks.client.listCoreGatewayTargets.mock.calls[0]![0];
    expect(request.gatewayId).toBe('test-gateway-id');
    expect(request.limit).toBe(50);
    expect(request.offset).toBe(0);
    expect(result).toContain('Total targets');
  });

  it('rejects an offset above the maximum', async () => {
    const result = await runGateway(['list-targets', 'test-gateway-id', '--offset', '100001']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Offset must be less than or equal to 100000');
  });

  it('rejects a limit above the maximum', async () => {
    const result = await runGateway(['list-targets', 'test-gateway-id', '--limit', '101']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Limit must be less than or equal to 100');
  });

  it('reports an unexpected error', async () => {
    controlPlaneMocks.client.listCoreGatewayTargets.mockRejectedValue(
      new Error('Unexpected error'),
    );

    const result = await runGateway(['list-targets', 'test-gateway-id']);

    expect(process.exitCode ?? 0).toBe(1);
    expect(result).toContain('Unexpected error');
  });
});

describe('Gateway validation regression', () => {
  it.each(['NaN', 'Infinity', '1.5', '9007199254740992'])(
    'rejects invalid numeric pagination %s before SDK calls',
    async (limit) => {
      await runGateway(['list', '--limit', limit]);
      expect(process.exitCode).toBe(1);
      expect(controlPlaneMocks.client.listCoreGateways).not.toHaveBeenCalled();
      process.exitCode = 0;
    },
  );
  it.each(['[]', 'null', 'true', '"text"'])(
    'rejects a non-object configuration %s',
    async (configuration) => {
      await runGateway(['create', '--protocol-configuration', configuration]);
      expect(process.exitCode).toBe(1);
      expect(controlPlaneMocks.client.createCoreGateway).not.toHaveBeenCalled();
      process.exitCode = 0;
    },
  );
});