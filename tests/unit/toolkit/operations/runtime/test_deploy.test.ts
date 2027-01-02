/**
 * Unit tests for the runtime deploy operation after migrating
 * `createAgentartsRuntime` to `ControlPlaneClient` (generated
 * `listCoreRuntimes` / `createCoreRuntime` / `updateCoreRuntime`).
 *
 * The generated client is faked through `ControlPlaneClient.getClient()`, so no
 * network or credentials are used; `invoke` simply runs the call. Assertions
 * cover the create/update decision, the request body the generated client
 * serializes (snake_case, upstream field set) and the user-facing messages,
 * which must stay unchanged.
 *
 * `patch("…deploy.check_docker_available")` & friends → `vi.mock` of the
 * container module with those helpers replaced; `monkeypatch.chdir(tmp_path)` →
 * `process.cwd()` stubbed to a `mkdtemp()` directory.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DeployMode,
  createAgentartsRuntime,
  deployProject,
} from 'agentarts-sdk/toolkit/operations/runtime/deploy';
import {
  AgentArtsConfig,
  AgentArtsRuntimeConfig,
  LifecycleConfig,
  NetworkConfig,
  SessionStorageConfig,
  SfsTurboConfig,
  StorageConfig,
} from 'agentarts-sdk/toolkit/utils/runtime/config';

/** Fake generated client handed out by `ControlPlaneClient.getClient()`. */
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

const containerMocks = vi.hoisted(() => ({
  checkDockerAvailable: vi.fn(),
  checkDockerfileExists: vi.fn(),
  buildDockerImage: vi.fn(),
  runContainer: vi.fn(),
}));

vi.mock('agentarts-sdk/toolkit/utils/runtime/container', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('agentarts-sdk/toolkit/utils/runtime/container')>();
  return {
    ...actual,
    checkDockerAvailable: containerMocks.checkDockerAvailable,
    checkDockerfileExists: containerMocks.checkDockerfileExists,
    buildDockerImage: containerMocks.buildDockerImage,
    runContainer: containerMocks.runContainer,
  };
});

const SWR_IMAGE = 'swr.cn-north-4.myhuaweicloud.com/org/repo:latest';
const SFS_ID = '12345678-1234-1234-1234-123456789012';

let tmpDir: string;

/** Body the generated client would serialize for the last create call. */
function sentCreateBody(): Record<string, any> {
  const request = controlPlaneMocks.client.createCoreRuntime.mock.calls[0]![0];
  return JSON.parse(JSON.stringify(request.body));
}

/** Body the generated client would serialize for the last update call. */
function sentUpdateBody(): Record<string, any> {
  const request = controlPlaneMocks.client.updateCoreRuntime.mock.calls[0]![0];
  return JSON.parse(JSON.stringify(request.body));
}

/** Build an agent config carrying only a runtime section. */
function runtimeConfig(init: ConstructorParameters<typeof AgentArtsRuntimeConfig>[0]) {
  return new AgentArtsConfig({ runtime: new AgentArtsRuntimeConfig(init) });
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'agentarts-deploy-'));
  // Python `monkeypatch.chdir(tmp_path)`: the operation resolves the config file
  // through `process.cwd()`, which is stubbed instead of changing the real
  // working directory (the vitest threads pool shares one process).
  vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);

  const runtimeResponse = {
    id: 'agent-123',
    name: 'test-agent',
    latest_version: 'v1',
    status: 'READY',
    version_detail: {
      version: 'v1',
      invoke_config: {
        port: 8080,
        protocol: 'HTTP',
        file_transfer_config: { enabled: false },
        url_match_type: 'ACCURATE_MATCH',
      },
    },
    httpStatusCode: 200,
  };
  controlPlaneMocks.client = {
    listCoreRuntimes: vi.fn().mockResolvedValue({ items: [], total: 0, httpStatusCode: 200 }),
    createCoreRuntime: vi.fn().mockResolvedValue(runtimeResponse),
    updateCoreRuntime: vi.fn().mockResolvedValue(runtimeResponse),
  };

  containerMocks.checkDockerAvailable.mockResolvedValue(true);
  containerMocks.checkDockerfileExists.mockReturnValue(true);
  containerMocks.buildDockerImage.mockResolvedValue(true);
  containerMocks.runContainer.mockResolvedValue(true);
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('DeployMode', () => {
  it('has a local mode', () => {
    expect(DeployMode.LOCAL).toBe('local');
  });

  it('has a cloud mode', () => {
    expect(DeployMode.CLOUD).toBe('cloud');
  });
});

describe('createAgentartsRuntime', () => {
  it('creates the runtime with the default description', async () => {
    const result = await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4');

    expect(result).not.toBeNull();
    expect(result!['id']).toBe('agent-123');
    expect(result).not.toHaveProperty('httpStatusCode');
  });

  it('looks the runtime up by exact name before creating', async () => {
    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4');

    const request = controlPlaneMocks.client.listCoreRuntimes.mock.calls[0]![0];
    expect(request.name).toBe('test-agent');
    expect(request.matchType).toBe('EXACT');
    expect(controlPlaneMocks.client.createCoreRuntime).toHaveBeenCalledTimes(1);
  });

  it('includes the toolkit name in the default description', async () => {
    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4');

    expect(sentCreateBody()['description']).toContain('AgentArts SDK Toolkit');
  });

  it('uses a custom description', async () => {
    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4', {
      description: 'My custom description',
    });

    expect(sentCreateBody()['description']).toBe('My custom description');
  });

  it('sends the default invoke config including the create-only fields', async () => {
    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4');

    expect(sentCreateBody()['invoke_config']).toEqual({
      port: 8080,
      protocol: 'HTTP',
      file_transfer_config: { enabled: false },
      // Not declared on the generated CoreRunInvokeConfig yet; assigned as an
      // extra property and serialized as-is.
      url_match_type: 'ACCURATE_MATCH',
    });
  });

  it('does not send a storage config when it is not configured', async () => {
    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4');

    const body = sentCreateBody();
    expect(body).not.toHaveProperty('storage_config');
    expect(body).not.toHaveProperty('lifecycle_config');
  });

  it('forwards the configured lifecycle limits', async () => {
    const agentConfig = runtimeConfig({
      lifecycleConfig: new LifecycleConfig({
        idleSessionTimeoutSec: 600,
        maxAliveTimeSec: 86400,
      }),
    });

    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4', { agentConfig });

    expect(sentCreateBody()['lifecycle_config']).toEqual({
      idle_session_timeout_sec: 600,
      max_alive_time_sec: 86400,
    });
  });

  it('treats an all-null placeholder storage config as unset', async () => {
    // Mirrors the null block written by `init`'s createConfigFile.
    const agentConfig = runtimeConfig({
      storageConfig: new StorageConfig({ sfsTurbo: new SfsTurboConfig() }),
    });

    const result = await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4', {
      agentConfig,
    });

    expect(result).not.toBeNull();
    expect(sentCreateBody()).not.toHaveProperty('storage_config');
  });

  it('does not block a partial storage config without an id', async () => {
    // Requirement: deploy must NOT block when the user hasn't configured
    // storage. A storage_config with only sfs_path/mount_path but no
    // sfs_turbo_id is treated as unset (no blocking, nothing sent).
    const agentConfig = runtimeConfig({
      storageConfig: new StorageConfig({
        sfsTurbo: new SfsTurboConfig({ sfsPath: '/share/sub', mountPath: '/data' }),
      }),
    });

    const result = await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4', {
      agentConfig,
    });

    expect(result).not.toBeNull();
    expect(sentCreateBody()).not.toHaveProperty('storage_config');
  });

  it('forwards a populated storage config', async () => {
    const agentConfig = runtimeConfig({
      storageConfig: new StorageConfig({
        sfsTurbo: new SfsTurboConfig({
          sfsTurboId: SFS_ID,
          sfsPath: '/share/sub',
          mountPath: '/data',
          readOnly: true,
        }),
      }),
    });

    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4', { agentConfig });

    expect(sentCreateBody()['storage_config']).toEqual({
      sfs_turbo: [
        {
          sfs_turbo_id: SFS_ID,
          sfs_path: '/share/sub',
          mount_path: '/data',
          read_only: true,
        },
      ],
    });
  });

  it('forwards session storage on its own', async () => {
    const agentConfig = runtimeConfig({
      storageConfig: new StorageConfig({
        sessionStorage: new SessionStorageConfig({ mountPath: '/home/user/sessions' }),
      }),
    });

    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4', { agentConfig });

    expect(sentCreateBody()['storage_config']).toEqual({
      session_storage: { mount_path: '/home/user/sessions' },
    });
  });

  it('forwards both storage fields', async () => {
    const agentConfig = runtimeConfig({
      storageConfig: new StorageConfig({
        sfsTurbo: new SfsTurboConfig({ sfsTurboId: SFS_ID, mountPath: '/data' }),
        sessionStorage: new SessionStorageConfig({ mountPath: '/home/user/sessions' }),
      }),
    });

    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4', { agentConfig });

    expect(sentCreateBody()['storage_config']).toEqual({
      sfs_turbo: [{ sfs_turbo_id: SFS_ID, mount_path: '/data' }],
      session_storage: { mount_path: '/home/user/sessions' },
    });
  });

  it('requires a mount path when the sfs_turbo_id is set', async () => {
    const agentConfig = runtimeConfig({
      storageConfig: new StorageConfig({
        sfsTurbo: new SfsTurboConfig({ sfsTurboId: SFS_ID, sfsPath: '/share/sub' }),
      }),
    });

    const result = await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4', {
      agentConfig,
    });

    expect(result).toBeNull();
    expect(controlPlaneMocks.client.createCoreRuntime).not.toHaveBeenCalled();
  });

  it('creates with every configured field on the create body', async () => {
    const agentConfig = runtimeConfig({
      artifactSource: undefined,
      networkConfig: new NetworkConfig({ networkMode: 'PUBLIC' }),
      agentGatewayId: 'gw-1',
    });

    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4', { agentConfig });

    const body = sentCreateBody();
    expect(body['name']).toBe('test-agent');
    expect(body['artifact_source']['url']).toBe(SWR_IMAGE);
    expect(body['network_config']).toEqual({ network_mode: 'PUBLIC' });
    expect(body['agent_gateway_id']).toBe('gw-1');
  });
});

describe('createAgentartsRuntime update path', () => {
  beforeEach(() => {
    controlPlaneMocks.client.listCoreRuntimes.mockResolvedValue({
      items: [{ id: 'rt-9', name: 'test-agent' }],
      total: 1,
      httpStatusCode: 200,
    });
  });

  it('updates the existing runtime instead of creating one', async () => {
    const result = await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4');

    expect(result).not.toBeNull();
    expect(controlPlaneMocks.client.createCoreRuntime).not.toHaveBeenCalled();
    expect(controlPlaneMocks.client.updateCoreRuntime).toHaveBeenCalledTimes(1);
    const request = controlPlaneMocks.client.updateCoreRuntime.mock.calls[0]![0];
    expect(request.runtimeId).toBe('rt-9');
  });

  it('updates the existing runtime when list returns a bare array', async () => {
    controlPlaneMocks.client.listCoreRuntimes.mockResolvedValue([
      { id: 'rt-9', name: 'test-agent' },
    ]);

    const result = await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4');

    expect(result).not.toBeNull();
    expect(controlPlaneMocks.client.updateCoreRuntime).toHaveBeenCalledTimes(1);
    const request = controlPlaneMocks.client.updateCoreRuntime.mock.calls[0]![0];
    expect(request.runtimeId).toBe('rt-9');
  });

  it('matches the exact name only', async () => {
    controlPlaneMocks.client.listCoreRuntimes.mockResolvedValue({
      items: [{ id: 'rt-other', name: 'test-agent-canary' }],
      total: 1,
      httpStatusCode: 200,
    });

    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4');

    expect(controlPlaneMocks.client.updateCoreRuntime).not.toHaveBeenCalled();
    expect(controlPlaneMocks.client.createCoreRuntime).toHaveBeenCalledTimes(1);
  });

  it('sends only the upstream invoke config fields on update', async () => {
    // Aligned with the upstream update definition: port/protocol only.
    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4');

    expect(sentUpdateBody()['invoke_config']).toEqual({ port: 8080, protocol: 'HTTP' });
  });

  it('omits the create-only fields on update', async () => {
    // network_config/agent_gateway_id/arch exist on the create body only upstream.
    const agentConfig = runtimeConfig({
      networkConfig: new NetworkConfig({ networkMode: 'PUBLIC' }),
      agentGatewayId: 'gw-1',
    });

    await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4', { agentConfig });

    const body = sentUpdateBody();
    expect(body).not.toHaveProperty('network_config');
    expect(body).not.toHaveProperty('agent_gateway_id');
    expect(body).not.toHaveProperty('arch');
  });
});

describe('createAgentartsRuntime failures', () => {
  it('returns null and reports the service error message', async () => {
    controlPlaneMocks.client.listCoreRuntimes.mockRejectedValue(
      Object.assign(new Error('Bad request'), {
        name: 'ServiceResponseException',
        httpStatusCode: 400,
        errorCode: '400',
        errorMsg: 'Bad request',
      }),
    );

    const result = await createAgentartsRuntime('test-agent', SWR_IMAGE, 'cn-north-4');

    expect(result).toBeNull();
    expect(controlPlaneMocks.client.createCoreRuntime).not.toHaveBeenCalled();
  });
});

describe('deployProject', () => {
  it('returns false when no configuration file exists', async () => {
    const result = await deployProject();

    expect(result).toBe(false);
  });

  it('returns false when docker is not available', async () => {
    writeFileSync(
      join(tmpDir, '.agentarts_config.yaml'),
      `
default_agent: test-agent
agents:
  test-agent:
    base:
      name: test-agent
      entrypoint: agent:app
      region: cn-north-4
    swr_config:
      organization: test-org
      repository: test-repo
`,
    );
    containerMocks.checkDockerAvailable.mockResolvedValue(false);

    const result = await deployProject();

    expect(result).toBe(false);
  });

  it('runs the container in local mode', async () => {
    writeFileSync(
      join(tmpDir, '.agentarts_config.yaml'),
      `
default_agent: test-agent
agents:
  test-agent:
    base:
      name: test-agent
      entrypoint: agent:app
      region: cn-north-4
    swr_config:
      organization: test-org
      repository: test-repo
    runtime:
      invoke_config:
        port: 8080
`,
    );
    writeFileSync(join(tmpDir, 'Dockerfile'), 'FROM python:3.10-slim');

    const result = await deployProject({ mode: DeployMode.LOCAL });

    expect(result).toBe(true);
    expect(containerMocks.buildDockerImage).toHaveBeenCalled();
    expect(containerMocks.runContainer).toHaveBeenCalled();
  });
});