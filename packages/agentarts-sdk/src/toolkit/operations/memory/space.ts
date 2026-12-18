/**
 * Space operations - CRUD for Memory Space (management plane).
 *
 * Ported from `agentarts/toolkit/operations/memory/space.py`. Every function is
 * asynchronous (PORTING.md §4) and returns a result object instead of raising,
 * exactly like the Python implementation.
 *
 * All control-plane (AK/SK) space calls route through `ControlPlaneClient` (the
 * generated `AgentArtsClient`): `createCoreSpaceApiKey` + `createCoreSpace`,
 * `showCoreSpace`, `listCoreSpaces`, `updateCoreSpace`, `deleteCoreSpace`.
 * Data-plane memory operations (API-Key auth) are NOT handled here and are left
 * on the existing `MemoryHttpService` data plane.
 *
 * The generated client returns the parsed JSON body, which is the flat space
 * payload the legacy `MemoryHttpService` parsed into `SpaceInfo`. Request bodies
 * declare every field the legacy client sent; nested user JSON (network_access,
 * customized strategies, tags) is assigned as-is and `JSON.stringify` passes it
 * through unchanged. No supplement classes are required.
 */

import {
  CreateCoreSpaceApiKeyRequest,
  CreateCoreSpaceRequest,
  CreateCoreSpaceRequestBody,
  DeleteCoreSpaceRequest,
  ListCoreSpacesRequest,
  ShowCoreSpaceRequest,
  UpdateCoreSpaceRequest,
  UpdateCoreSpaceRequestBody,
} from '@huaweicloud/huaweicloud-sdk-agentarts';

import { SpaceInfo } from '../../../sdk/memory/index.js';
import { ControlPlaneClient } from '../../../sdk/service/control-plane-client.js';
import { MemoryAPIException } from '../../../sdk/service/http-client.js';
import { getLogger } from '../../../sdk/utils/logging.js';

import { SpaceListResult, SpaceResult } from './models.js';

const logger = getLogger('toolkit.operations.memory.space');

/** Options shared by every space operation. */
export interface SpaceOperationOptions {
  /** Region name (optional, defaults to cn-north-4). */
  region?: string | null;
  /** Skip SSL certificate verification (default: false). */
  skipSslVerification?: boolean;
  /** Additional (ignored) parameters, kept for backward compatibility. */
  [key: string]: any;
}

/** Options of {@link createSpace}. */
export interface CreateSpaceOptions extends SpaceOperationOptions {
  /** Message TTL in hours (default: 168, range: 1-8760). */
  messageTtlHours?: number;
  /** Space description (optional). */
  description?: string | null;
  /** Memory extraction idle time in seconds (optional). */
  memoryExtractIdleSeconds?: number | null;
  /** Memory extraction max tokens (optional). */
  memoryExtractMaxTokens?: number | null;
  /** Memory extraction max messages (optional). */
  memoryExtractMaxMessages?: number | null;
  /** Built-in memory strategies (optional list). */
  memoryStrategiesBuiltin?: string[] | null;
  /** Custom memory strategies (optional list of dicts). */
  memoryStrategiesCustomized?: Record<string, any>[] | null;
  /** Tags for the space (optional list of key-value dicts). */
  tags?: Array<Record<string, string>> | null;
  /** Enable public access (default: true). */
  publicAccessEnable?: boolean;
  /** Private VPC ID (requires `privateSubnetId`). */
  privateVpcId?: string | null;
  /** Private subnet ID (requires `privateVpcId`). */
  privateSubnetId?: string | null;
}

/** Options of {@link updateSpace}. */
export interface UpdateSpaceOptions extends SpaceOperationOptions {
  /** New space name (optional). */
  name?: string | null;
  /** New space description (optional). */
  description?: string | null;
  /** New message TTL in hours (optional). */
  messageTtlHours?: number | null;
  /** Enable/disable memory extraction (optional). */
  enableMemoryExtract?: boolean | null;
  /** Memory extraction idle time in seconds (optional). */
  memoryExtractIdleSeconds?: number | null;
  /** Memory extraction max tokens (optional). */
  memoryExtractMaxTokens?: number | null;
  /** Memory extraction max messages (optional). */
  memoryExtractMaxMessages?: number | null;
  /** Built-in memory strategies (optional list). */
  memoryStrategiesBuiltin?: string[] | null;
  /** Tags for the space (optional list of key-value dicts). */
  tags?: Array<Record<string, string>> | null;
}

/** Options of {@link listSpaces}. */
export interface ListSpacesOptions extends SpaceOperationOptions {
  /** Maximum number of spaces to return (default: 20). */
  limit?: number;
  /** Offset for pagination (default: 0). */
  offset?: number;
}

/**
 * Build the management-plane channel for space calls.
 *
 * Uses the Huawei Cloud SDK Core credential provider chain (AK/SK). Credentials
 * can be provided via environment variables (`HUAWEICLOUD_SDK_AK` /
 * `HUAWEICLOUD_SDK_SK`), a configuration file or the metadata service.
 *
 * @param region Region name (optional, defaults to cn-north-4).
 * @param verifySsl SSL verification setting (default: true).
 */
export async function _getClient(
  region?: string | null,
  verifySsl: boolean | string = true,
): Promise<ControlPlaneClient> {
  return ControlPlaneClient.create({
    ...(region ? { region } : {}),
    ignoreSslVerification: verifySsl === false,
    ...(typeof verifySsl === 'string' ? { caPath: verifySsl } : {}),
  });
}

/** HTTP status of a generated-client service error, `undefined` for transport errors. */
function _serviceStatus(error: unknown): number | undefined {
  const status = (error as { httpStatusCode?: unknown } | null)?.httpStatusCode;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Run one generated-client call, adapting errors to the legacy `MemoryAPIException`.
 *
 * The legacy `MemoryHttpService` raised `MemoryAPIException` whose message is
 * `[error_code] HTTP status: error_msg`; the operations surface that string as
 * `SpaceResult.error`, so the generated SDK exceptions are translated the same
 * way. Retry policy and failure logging are applied by
 * `ControlPlaneClient.invoke`.
 */
async function _invoke<T>(
  control: ControlPlaneClient,
  operation: string,
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await control.invoke(operation, call);
  } catch (error) {
    const status = _serviceStatus(error);
    if (status === undefined) {
      throw new MemoryAPIException(0, 'NETWORK_ERROR', String(error));
    }
    const details = error as { errorCode?: string; errorMsg?: string };
    throw new MemoryAPIException(
      status,
      details.errorCode ?? 'UNKNOWN_ERROR',
      details.errorMsg ?? (error instanceof Error ? error.message : String(error)),
    );
  }
}

/** Convert a `SpaceInfo` object to a dictionary for backward compatibility. */
export function _spaceInfoToDict(space: SpaceInfo): Record<string, any> {
  return {
    id: space.id,
    name: space.name,
    description: space.description,
    message_ttl_hours: space.messageTtlHours,
    status: space.status,
    created_at: space.createdAt,
    updated_at: space.updatedAt,
    memory_extract_enabled: space.memoryExtractEnabled,
    memory_extract_idle_seconds: space.memoryExtractIdleSeconds,
    memory_extract_max_tokens: space.memoryExtractMaxTokens,
    memory_extract_max_messages: space.memoryExtractMaxMessages,
    memory_strategies_builtin: space.memoryStrategiesBuiltin,
    memory_strategies_customized: space.memoryStrategiesCustomized,
    api_key: space.apiKey,
    api_key_id: space.apiKeyId,
    public_access: space.publicAccess,
    private_access: space.privateAccess,
  };
}

/** Map a generated space response body to the legacy `SpaceInfo`. */
function _bodyToSpaceInfo(body: any): SpaceInfo {
  return SpaceInfo.fromDict(body ?? {});
}

/**
 * Create a Memory Space.
 *
 * Uses AK/SK authentication via environment variables:
 * `HUAWEICLOUD_SDK_AK` (access key) and `HUAWEICLOUD_SDK_SK` (secret key).
 *
 * @param name Space name, required (1-128 characters).
 * @param options Space configuration.
 * @returns `SpaceResult` with `spaceId` and space details.
 */
export async function createSpace(
  name: string,
  options: CreateSpaceOptions = {},
): Promise<SpaceResult> {
  try {
    const verifySsl = !options.skipSslVerification;
    const control = await _getClient(options.region, verifySsl);
    const client = control.getClient();

    // The control plane mints an API Key first, then binds it to the space via
    // api_key_id; the plaintext key is returned only once.
    const keyResponse = await _invoke(control, 'CreateCoreSpaceApiKey', () =>
      client.createCoreSpaceApiKey(new CreateCoreSpaceApiKeyRequest()),
    );
    const apiKeyId = keyResponse.id;
    // The generated client resolves to the plain service JSON (snake_case).
    const apiKey = (keyResponse as any).api_key ?? (keyResponse as any).apiKey;

    const networkAccess: Record<string, any> = {
      public_access_enable: options.publicAccessEnable ?? true,
    };
    if (options.privateVpcId != null && options.privateSubnetId != null) {
      networkAccess['private_access_config'] = {
        enable: true,
        vpc_id: options.privateVpcId,
        subnet_id: options.privateSubnetId,
      };
    }

    const body = new CreateCoreSpaceRequestBody();
    body.name = name;
    body.messageTtlHours = options.messageTtlHours ?? 168;
    body.description = options.description ?? undefined;
    body.memoryExtractIdleSeconds = options.memoryExtractIdleSeconds ?? undefined;
    body.memoryExtractMaxTokens = options.memoryExtractMaxTokens ?? undefined;
    body.memoryExtractMaxMessages = options.memoryExtractMaxMessages ?? undefined;
    body.memoryStrategiesBuiltin = options.memoryStrategiesBuiltin ?? undefined;
    body.memoryStrategiesCustomized = (options.memoryStrategiesCustomized ?? undefined) as any;
    body.tags = (options.tags ?? undefined) as any;
    body.networkAccess = networkAccess as any;
    body.apiKeyId = apiKeyId;

    const response = await _invoke(control, 'CreateCoreSpace', () =>
      client.createCoreSpace(new CreateCoreSpaceRequest().withBody(body)),
    );

    const space = _bodyToSpaceInfo(response);
    // Preserve the legacy injection of the plaintext key and its id.
    space.apiKey = apiKey;
    space.apiKeyId = apiKeyId;

    const spaceId = space.id;
    const spaceDict = _spaceInfoToDict(space);

    logger.info(`Space created successfully: ${spaceId}`);
    return new SpaceResult({ success: true, spaceId, space: spaceDict });
  } catch (error) {
    logger.exception(`Failed to create space: ${_errorMessage(error)}`);
    return new SpaceResult({ success: false, error: _errorMessage(error) });
  }
}

/**
 * Get Space details.
 *
 * @param spaceId Space ID.
 * @param options Operation options.
 * @returns `SpaceResult` with space details.
 */
export async function getSpace(spaceId: string, options: SpaceOperationOptions = {}): Promise<SpaceResult> {
  try {
    const verifySsl = !options.skipSslVerification;
    const control = await _getClient(options.region, verifySsl);
    const response = await _invoke(control, 'ShowCoreSpace', () =>
      control.getClient().showCoreSpace(new ShowCoreSpaceRequest().withSpaceId(spaceId)),
    );
    const spaceDict = _spaceInfoToDict(_bodyToSpaceInfo(response));

    logger.info(`Retrieved space: ${spaceId}`);
    return new SpaceResult({ success: true, spaceId, space: spaceDict });
  } catch (error) {
    logger.exception(`Failed to get space ${spaceId}: ${_errorMessage(error)}`);
    return new SpaceResult({ success: false, spaceId, error: _errorMessage(error) });
  }
}

/**
 * List Spaces.
 *
 * @param options Pagination and operation options.
 * @returns `SpaceListResult` with the list of spaces.
 */
export async function listSpaces(options: ListSpacesOptions = {}): Promise<SpaceListResult> {
  try {
    const limit = options.limit ?? 20;
    const offset = options.offset ?? 0;
    const verifySsl = !options.skipSslVerification;
    const control = await _getClient(options.region, verifySsl);
    const response = await _invoke(control, 'ListCoreSpaces', () =>
      control.getClient().listCoreSpaces(new ListCoreSpacesRequest().withLimit(limit).withOffset(offset)),
    );

    // Convert to a list of dicts to stay backwards compatible.
    const items: any[] = Array.isArray(response?.spaces) ? (response.spaces as any[]) : [];
    const spaces = items.map((space) => _spaceInfoToDict(_bodyToSpaceInfo(space)));
    const total = response?.total ?? 0;

    logger.info(`Listed ${spaces.length} spaces`);
    return new SpaceListResult({ success: true, spaces, total });
  } catch (error) {
    logger.exception(`Failed to list spaces: ${_errorMessage(error)}`);
    return new SpaceListResult({ success: false, error: _errorMessage(error) });
  }
}

/**
 * Update a Space.
 *
 * @param spaceId Space ID.
 * @param options Fields to update.
 * @returns `SpaceResult` with the updated space details.
 */
export async function updateSpace(
  spaceId: string,
  options: UpdateSpaceOptions = {},
): Promise<SpaceResult> {
  try {
    const verifySsl = !options.skipSslVerification;
    const control = await _getClient(options.region, verifySsl);

    const body = new UpdateCoreSpaceRequestBody();
    body.name = options.name ?? undefined;
    body.description = options.description ?? undefined;
    body.messageTtlHours = options.messageTtlHours ?? undefined;
    body.memoryExtractEnabled = options.enableMemoryExtract ?? undefined;
    body.memoryExtractIdleSeconds = options.memoryExtractIdleSeconds ?? undefined;
    body.memoryExtractMaxTokens = options.memoryExtractMaxTokens ?? undefined;
    body.memoryExtractMaxMessages = options.memoryExtractMaxMessages ?? undefined;
    body.memoryStrategiesBuiltin = options.memoryStrategiesBuiltin ?? undefined;
    body.tags = (options.tags ?? undefined) as any;

    const response = await _invoke(control, 'UpdateCoreSpace', () =>
      control
        .getClient()
        .updateCoreSpace(new UpdateCoreSpaceRequest().withSpaceId(spaceId).withBody(body)),
    );
    const spaceDict = _spaceInfoToDict(_bodyToSpaceInfo(response));

    logger.info(`Space updated successfully: ${spaceId}`);
    return new SpaceResult({ success: true, spaceId, space: spaceDict });
  } catch (error) {
    logger.exception(`Failed to update space ${spaceId}: ${_errorMessage(error)}`);
    return new SpaceResult({ success: false, spaceId, error: _errorMessage(error) });
  }
}

/**
 * Delete a Space.
 *
 * @param spaceId Space ID.
 * @param options Operation options.
 * @returns `SpaceResult` indicating success or failure.
 */
export async function deleteSpace(
  spaceId: string,
  options: SpaceOperationOptions = {},
): Promise<SpaceResult> {
  try {
    const verifySsl = !options.skipSslVerification;
    const control = await _getClient(options.region, verifySsl);
    await _invoke(control, 'DeleteCoreSpace', () =>
      control.getClient().deleteCoreSpace(new DeleteCoreSpaceRequest().withSpaceId(spaceId)),
    );

    logger.info(`Space deleted successfully: ${spaceId}`);
    return new SpaceResult({ success: true, spaceId });
  } catch (error) {
    logger.exception(`Failed to delete space ${spaceId}: ${_errorMessage(error)}`);
    return new SpaceResult({ success: false, spaceId, error: _errorMessage(error) });
  }
}

/** `str(exc)` counterpart: never throw while formatting an error. */
function _errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}