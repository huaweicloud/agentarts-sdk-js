/**
 * AgentArts Gateway CLI Commands.
 *
 * Provides CLI commands for MCP (Model Context Protocol) gateway operations.
 *
 * Management-plane calls go through `ControlPlaneClient` (the generated
 * `AgentArtsClient`) using the generated request classes. The high-level
 * `GatewayClient` is deliberately NOT used or modified here, so the published
 * SDK surface keeps its original behaviour.
 *
 * Request fidelity: the generated request bodies declare every field the legacy
 * payload sent, so only those fields are populated (generated extras such as
 * `agent_gateway_id` / `is_check_permission` stay unset and are therefore not
 * serialized). Nested configuration objects are the user-supplied JSON objects;
 * the generated client serializes the body with `JSON.stringify`, so unknown
 * user keys are preserved. No supplement classes are needed for the gateway
 * models.
 */

import { createInterface } from 'node:readline/promises';
import { Command, InvalidArgumentError } from 'commander';

import {
  CreateCoreGatewayRequest,
  CreateCoreGatewayRequestBody,
  CreateCoreGatewayTargetRequest,
  CreateCoreGatewayTargetRequestBody,
  DeleteCoreGatewayRequest,
  DeleteCoreGatewayTargetRequest,
  ListCoreGatewaysRequest,
  ListCoreGatewayTargetsRequest,
  ShowCoreGatewayRequest,
  ShowCoreGatewayTargetRequest,
  UpdateCoreGatewayRequest,
  UpdateCoreGatewayRequestBody,
  UpdateCoreGatewayTargetRequest,
  UpdateCoreGatewayTargetRequestBody,
} from '@huaweicloud/huaweicloud-sdk-agentarts';

import { ControlPlaneClient } from '../../../sdk/service/control-plane-client.js';
import type { RequestResult } from '../../../sdk/service/http-client.js';
import { IAMClient } from '../../../sdk/service/iam-client.js';
import { generateRandomString } from '../../../sdk/utils/common.js';
import { echoError, echoSuccess, echoWarning } from '../../utils/common.js';

/** Parse a JSON string to an object. */
export function parseJson(value?: string | null, kind: 'object' | 'array' = 'object'): any {
  if (!value) {
    return null;
  }
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) !== (kind === 'array')) {
      throw new Error('Invalid JSON format');
    }
    return parsed;
  } catch {
    throw new Error('Invalid JSON format');
  }
}

function resourceId(value: string): string {
  if (!value.trim()) throw new InvalidArgumentError('Resource ID cannot be empty');
  return value;
}

/** `ControlPlaneClient` used for gateway management calls. */
async function getGatewayControl(verifySsl = true): Promise<ControlPlaneClient> {
  return ControlPlaneClient.create({ ignoreSslVerification: !verifySsl });
}

/** Response body without the transport status field added by the SDK client. */
function responseBody(response: any): Record<string, any> | null {
  if (response === null || response === undefined) {
    return null;
  }
  if (typeof response !== 'object') {
    return response;
  }
  const body = { ...(response as Record<string, any>) };
  delete body['httpStatusCode'];
  return body;
}

/** HTTP status of a generated-client service error, `undefined` for transport errors. */
function serviceStatus(error: unknown): number | undefined {
  const status = (error as { httpStatusCode?: unknown } | null)?.httpStatusCode;
  return typeof status === 'number' ? status : undefined;
}

/** Legacy `RequestResult`-shaped view of one generated-client call. */
type GatewayCallResult = Pick<RequestResult, 'success' | 'data' | 'error'>;

/**
 * Run one generated-client call and adapt it to the legacy `RequestResult` shape.
 *
 * The generated SDK returns plain JSON response objects and raises on failure,
 * while the rendering helpers below consume `RequestResult`:
 *
 * - success: `data` is the response JSON without `httpStatusCode` - the same
 *   body the legacy raw JSON response produced.
 * - service error: `data` carries `error_code` / `error_msg` so `handleError`
 *   prints `Error <op> (Code: <code>): <msg>`.
 * - transport error: `error` keeps `BaseHTTPClient`'s `Request error: ...`
 *   wording.
 *
 * Retry policy and failure logging are applied by `ControlPlaneClient.invoke`.
 */
async function callGenerated(
  operation: string,
  control: ControlPlaneClient,
  call: () => Promise<any>,
): Promise<GatewayCallResult> {
  try {
    return { success: true, data: responseBody(await control.invoke(operation, call)), error: null };
  } catch (error) {
    const status = serviceStatus(error);
    if (status !== undefined) {
      const details = error as { errorCode?: string; errorMsg?: string };
      const errorCode = details.errorCode ?? String(status);
      const errorMsg = details.errorMsg ?? (error instanceof Error ? error.message : String(error));
      return {
        success: false,
        data: { error_code: errorCode, error_msg: errorMsg },
        error: errorMsg,
      };
    }
    return {
      success: false,
      data: null,
      error: `Request error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Format data as indented JSON, or as a string when serialization fails. */
export function formatOutput(data: any): string {
  try {
    return JSON.stringify(data, null, 2);
  } catch {
    return String(data);
  }
}

function handleError(operation: string, result: Pick<RequestResult, 'data' | 'error'>): void {
  if (
    result.data !== null &&
    typeof result.data === 'object' &&
    'error_msg' in (result.data as any) &&
    'error_code' in (result.data as any)
  ) {
    process.exitCode = 1;
    echoError(
      `Error ${operation} (Code: ${(result.data as any)['error_code']}): ${(result.data as any)['error_msg']}`,
    );
  } else {
    process.exitCode = 1;
    echoError(`Error ${operation}: ${result.data ? formatOutput(result.data) : result.error}`);
  }
}

async function confirm(message: string, defaultValue = false): Promise<boolean> {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await readline.question(`${message} ${defaultValue ? '[Y/n]' : '[y/N]'}: `))
      .trim()
      .toLowerCase();
    if (!answer) {
      return defaultValue;
    }
    return answer === 'y' || answer === 'yes';
  } finally {
    readline.close();
  }
}

function validatePagination(options: { limit?: number; offset?: number }): {
  limit: number;
  offset: number;
} {
  for (const [name, value] of Object.entries(options)) {
    if (value !== undefined && !Number.isSafeInteger(value)) {
      throw new Error(`${name} must be a safe integer`);
    }
  }
  let offset = options.offset;
  if (offset === undefined) {
    offset = 0;
  } else if (offset < 0) {
    throw new Error('Offset must be greater than or equal to 0');
  } else if (offset > 100000) {
    throw new Error('Offset must be less than or equal to 100000');
  }

  let limit = options.limit;
  if (limit === undefined) {
    limit = 50;
  } else if (limit < 1) {
    throw new Error('Limit must be greater than 0');
  } else if (limit > 100) {
    throw new Error('Limit must be less than or equal to 100');
  }
  return { limit, offset };
}

function commaList(value?: string | null): string[] | null {
  return value ? value.split(',') : null;
}

/**
 * Return the gateway agency name, bootstrapping the agency when missing.
 *
 * Reproduces the agency bootstrap the legacy `GatewayClient.createGateway`
 * performed, including the error text on a non-409 failure. Creating the IAM
 * agency is an IAM v5 call, not an AgentArts management-plane call, so it keeps
 * the `IAMClient` flow.
 */
async function ensureAgencyName(verifySsl: boolean): Promise<string> {
  const iamClient = new IAMClient(verifySsl);

  const agencyName = 'AgentArtsCoreGateway';
  const servicePrincipal = 'service.WorkloadSandboxMetadata';
  const trustPolicy = {
    Version: '5.0',
    Statement: [
      {
        Action: ['sts:agencies:assume'],
        Effect: 'Allow',
        Principal: {
          Service: [servicePrincipal],
        },
      },
    ],
  };

  try {
    await iamClient.createAgencyWithPolicy(
      agencyName,
      JSON.stringify(trustPolicy),
      'AgentArtsCoreGatewayIdentityAgencyPolicy',
    );
  } catch (error) {
    // A 409 Conflict means the agency already exists with the right policy. The generated
    // IAM exception exposes the status as a property (its message may only say "already exists"),
    // so check both the status code and the message text.
    const status = (error as any)?.statusCode ?? (error as any)?.httpStatusCode;
    const message = String(error);
    const alreadyExists = status === 409
      || /(?:^|\D)409(?:\D|$)/.test(message)
      || /already exists/i.test(message);
    if (!alreadyExists) {
      throw new Error(
        `Failed to create agency with policy. Please provide a valid agency_name parameter. ` +
          `Error: ${error}`,
      );
    }
  }
  return agencyName;
}

/** Build the `agentarts gateway` command tree. */
export function createGatewayCommand(): Command {
  const gateway = new Command('gateway').description('Gateway management commands');

  gateway
    .command('create')
    .description('Create a new gateway')
    .option('-n, --name <name>', 'Gateway name')
    .option('-d, --description <description>', 'Gateway description')
    .option('--protocol-type <type>', 'Protocol type (default: mcp)', 'mcp')
    .option('--authorizer-type <type>', 'Authorizer type (default: iam)', 'iam')
    .option('--agency-name <name>', 'Agency name')
    .option('--authorizer-configuration <json>', 'Authorizer configuration (JSON format)')
    .option('--protocol-configuration <json>', 'Protocol configuration (JSON format)')
    .option('--log-delivery-configuration <json>', 'Log delivery configuration (JSON format)')
    .option(
      '--outbound-network-configuration <json>',
      'Outbound network configuration (JSON format)',
    )
    .option('--tags <json>', 'Resource tags (JSON format)')
    .option('-k, --skip-ssl-verification', 'Skip SSL certificate verification', false)
    .action(async (options: Record<string, any>) => {
      try {
        const authorizerConfiguration = parseJson(options.authorizerConfiguration);
        const protocolConfiguration = parseJson(options.protocolConfiguration);
        let logDeliveryConfiguration = parseJson(options.logDeliveryConfiguration);
        let outboundNetworkConfiguration = parseJson(options.outboundNetworkConfiguration);
        const tags = parseJson(options.tags, 'array');

        const name = options.name ?? `gateway-${generateRandomString(8)}`;
        const verifySsl = !options.skipSslVerification;
        const agencyName = options.agencyName ?? (await ensureAgencyName(verifySsl));

        if (logDeliveryConfiguration === null) {
          logDeliveryConfiguration = { enabled: false };
        }
        if (outboundNetworkConfiguration === null) {
          outboundNetworkConfiguration = { network_mode: 'public' };
        }

        const body = new CreateCoreGatewayRequestBody();
        body.name = name;
        body.description = options.description;
        body.protocolType = options.protocolType ?? 'mcp';
        body.authorizerType = options.authorizerType ?? 'iam';
        body.agencyName = agencyName;
        body.authorizerConfiguration = authorizerConfiguration ?? undefined;
        body.protocolConfiguration = protocolConfiguration ?? undefined;
        body.logDeliveryConfiguration = logDeliveryConfiguration;
        body.outboundNetworkConfiguration = outboundNetworkConfiguration;
        body.tags = tags ?? undefined;

        const control = await getGatewayControl(verifySsl);
        const result = await callGenerated('CreateCoreGateway', control, () =>
          control.getClient().createCoreGateway(new CreateCoreGatewayRequest().withBody(body)),
        );

        if (result.success) {
          echoSuccess('Gateway created successfully:');
          echoSuccess(formatOutput(result.data));
        } else {
          handleError('creating gateway', result);
        }
      } catch (error) {
        process.exitCode = 1;
        if (error instanceof Error && error.message === 'Invalid JSON format') {
          echoError(error.message);
        } else {
          echoError(`Unexpected error: ${error}`);
        }
      }
    });

  gateway
    .command('update')
    .description('Update an existing gateway')
    .argument('<gatewayId>', 'Gateway ID', resourceId)
    .option('-d, --description <description>', 'Gateway description')
    .option('--protocol-configuration <json>', 'Protocol configuration (JSON format)')
    .option('--log-delivery-configuration <json>', 'Log delivery configuration (JSON format)')
    .option('--tags <json>', 'Resource tags (JSON format)')
    .option('-k, --skip-ssl-verification', 'Skip SSL certificate verification', false)
    .action(async (gatewayId: string, options: Record<string, any>) => {
      try {
        const protocolConfiguration = parseJson(options.protocolConfiguration);
        const logDeliveryConfiguration = parseJson(options.logDeliveryConfiguration);
        const tags = parseJson(options.tags, 'array');

        if (
          options.description === undefined &&
          protocolConfiguration === null &&
          logDeliveryConfiguration === null &&
          tags === null
        ) {
          const updateableFields = [
            'description',
            'protocol_configuration',
            'log_delivery_configuration',
            'tags',
          ];
          throw new Error(
            `At least one parameter must be provided for update. Available fields: ${updateableFields.join(', ')}`,
          );
        }

        const body = new UpdateCoreGatewayRequestBody();
        body.description = options.description;
        body.protocolConfiguration = protocolConfiguration ?? undefined;
        body.logDeliveryConfiguration = logDeliveryConfiguration ?? undefined;
        body.tags = tags ?? undefined;

        const control = await getGatewayControl(!options.skipSslVerification);
        const result = await callGenerated('UpdateCoreGateway', control, () =>
          control
            .getClient()
            .updateCoreGateway(
              new UpdateCoreGatewayRequest().withGatewayId(gatewayId).withBody(body),
            ),
        );

        if (result.success) {
          echoSuccess('Gateway updated successfully:');
          echoSuccess(formatOutput(result.data));
        } else {
          handleError('updating gateway', result);
        }
      } catch (error) {
        process.exitCode = 1;
        if (error instanceof Error && error.message === 'Invalid JSON format') {
          echoError(error.message);
        } else {
          echoError(`Unexpected error: ${error}`);
        }
      }
    });

  gateway
    .command('delete')
    .description('Delete a gateway')
    .argument('<gatewayId>', 'Gateway ID', resourceId)
    .option('-k, --skip-ssl-verification', 'Skip SSL certificate verification', false)
    .action(async (gatewayId: string, options: Record<string, any>) => {
      try {
        echoWarning(
          `Are you sure you want to delete gateway ${gatewayId}? This action cannot be undone.`,
        );
        if (!(await confirm('Do you want to proceed?'))) {
          echoSuccess('Deletion cancelled');
          return;
        }

        const control = await getGatewayControl(!options.skipSslVerification);
        const result = await callGenerated('DeleteCoreGateway', control, () =>
          control
            .getClient()
            .deleteCoreGateway(new DeleteCoreGatewayRequest().withGatewayId(gatewayId)),
        );
        if (result.success) {
          echoSuccess('Gateway deleted successfully');
        } else {
          handleError('deleting gateway', result);
        }
      } catch (error) {
        process.exitCode = 1;
        echoError(`Unexpected error: ${error}`);
      }
    });

  gateway
    .command('get')
    .description('Get details of a gateway')
    .argument('<gatewayId>', 'Gateway ID', resourceId)
    .option('-k, --skip-ssl-verification', 'Skip SSL certificate verification', false)
    .action(async (gatewayId: string, options: Record<string, any>) => {
      try {
        const control = await getGatewayControl(!options.skipSslVerification);
        const result = await callGenerated('ShowCoreGateway', control, () =>
          control
            .getClient()
            .showCoreGateway(new ShowCoreGatewayRequest().withGatewayId(gatewayId)),
        );
        if (result.success) {
          echoSuccess('Gateway details:');
          echoSuccess(formatOutput(result.data));
        } else {
          handleError('getting gateway', result);
        }
      } catch (error) {
        process.exitCode = 1;
        echoError(`Unexpected error: ${error}`);
      }
    });

  gateway
    .command('list')
    .description('List gateways')
    .option('--name <name>', 'Gateway name')
    .option('--status <status>', 'Gateway status')
    .option('--gateway-id <id>', 'Gateway ID')
    .option('--tag-key-exists <keys>', 'Tag key exists filter (comma-separated)')
    .option('--tag-key-matches <keys>', 'Tag key matches filter (comma-separated)')
    .option('--tag-value-matches <values>', 'Tag value matches filter (comma-separated)')
    .option('--tag-match-policy <policy>', 'Tag match policy (ALL/ANY)')
    .option('--limit <number>', 'Limit for pagination (default: 50, min: 1, max: 100)')
    .option('--offset <number>', 'Offset for pagination (default: 0, min: 0, max: 100000)')
    .option('-k, --skip-ssl-verification', 'Skip SSL certificate verification', false)
    .action(async (options: Record<string, any>) => {
      try {
        const { limit, offset } = validatePagination({
          limit: options.limit !== undefined ? Number(options.limit) : undefined,
          offset: options.offset !== undefined ? Number(options.offset) : undefined,
        });

        const request = new ListCoreGatewaysRequest();
        if (options.name !== undefined) {
          request.withName(options.name);
        }
        if (options.status !== undefined) {
          request.withStatus(options.status);
        }
        if (options.gatewayId !== undefined) {
          request.withGatewayId(options.gatewayId);
        }
        const tagKeyExists = commaList(options.tagKeyExists);
        if (tagKeyExists !== null) {
          request.withTagKeyExists(tagKeyExists);
        }
        const tagKeyMatches = commaList(options.tagKeyMatches);
        if (tagKeyMatches !== null) {
          request.withTagKeyMatches(tagKeyMatches);
        }
        const tagValueMatches = commaList(options.tagValueMatches);
        if (tagValueMatches !== null) {
          request.withTagValueMatches(tagValueMatches);
        }
        if (options.tagMatchPolicy !== undefined) {
          request.withTagMatchPolicy(options.tagMatchPolicy);
        }
        request.withLimit(limit);
        request.withOffset(offset);

        const control = await getGatewayControl(!options.skipSslVerification);
        const result = await callGenerated('ListCoreGateways', control, () =>
          control.getClient().listCoreGateways(request),
        );

        if (result.success) {
          echoSuccess(`Total gateways: ${(result.data as any)?.total ?? 0}`);
          echoSuccess('Gateways:');
          echoSuccess(formatOutput((result.data as any)?.gateways ?? []));
        } else {
          handleError('listing gateways', result);
        }
      } catch (error) {
        process.exitCode = 1;
        echoError(`Unexpected error: ${error}`);
      }
    });

  gateway
    .command('create-target')
    .description('Create a new gateway target')
    .argument('<gatewayId>', 'Gateway ID', resourceId)
    .requiredOption('--target-configuration <json>', 'Target configuration (JSON format)')
    .option('-n, --name <name>', 'Target name')
    .option('-d, --description <description>', 'Target description')
    .option(
      '--credential-provider-configuration <json>',
      'Credential provider configuration (JSON format)',
    )
    .option('-k, --skip-ssl-verification', 'Skip SSL certificate verification', false)
    .action(async (gatewayId: string, options: Record<string, any>) => {
      try {
        const targetConfiguration = parseJson(options.targetConfiguration);
        let credentialProviderConfiguration = parseJson(options.credentialProviderConfiguration);

        const name = options.name ?? `target-${generateRandomString(8)}`;
        if (credentialProviderConfiguration === null) {
          credentialProviderConfiguration = { credential_provider_type: 'none' };
        }

        const body = new CreateCoreGatewayTargetRequestBody();
        body.name = name;
        body.description = options.description;
        body.targetConfiguration = targetConfiguration;
        body.credentialProviderConfiguration = credentialProviderConfiguration;

        const control = await getGatewayControl(!options.skipSslVerification);
        const result = await callGenerated('CreateCoreGatewayTarget', control, () =>
          control
            .getClient()
            .createCoreGatewayTarget(
              new CreateCoreGatewayTargetRequest().withGatewayId(gatewayId).withBody(body),
            ),
        );

        if (result.success) {
          echoSuccess('Target created successfully:');
          echoSuccess(formatOutput(result.data));
        } else {
          handleError('creating target', result);
        }
      } catch (error) {
        process.exitCode = 1;
        if (error instanceof Error && error.message === 'Invalid JSON format') {
          echoError(error.message);
        } else {
          echoError(`Unexpected error: ${error}`);
        }
      }
    });

  gateway
    .command('update-target')
    .description('Update an existing gateway target')
    .argument('<gatewayId>', 'Gateway ID', resourceId)
    .argument('<targetId>', 'Target ID', resourceId)
    .option('-n, --name <name>', 'Target name')
    .option('-d, --description <description>', 'Target description')
    .option('--target-configuration <json>', 'Target configuration (JSON format)')
    .option(
      '--credential-provider-configuration <json>',
      'Credential provider configuration (JSON format)',
    )
    .option('-k, --skip-ssl-verification', 'Skip SSL certificate verification', false)
    .action(async (gatewayId: string, targetId: string, options: Record<string, any>) => {
      try {
        const targetConfiguration = parseJson(options.targetConfiguration);
        const credentialProviderConfiguration = parseJson(options.credentialProviderConfiguration);

        if (
          options.name === undefined &&
          options.description === undefined &&
          targetConfiguration === null &&
          credentialProviderConfiguration === null
        ) {
          const updateableFields = [
            'name',
            'description',
            'target_configuration',
            'credential_provider_configuration',
          ];
          throw new Error(
            `At least one parameter must be provided for update. Available fields: ${updateableFields.join(', ')}`,
          );
        }

        const body = new UpdateCoreGatewayTargetRequestBody();
        body.name = options.name;
        body.description = options.description;
        body.targetConfiguration = targetConfiguration ?? undefined;
        body.credentialProviderConfiguration = credentialProviderConfiguration ?? undefined;

        const control = await getGatewayControl(!options.skipSslVerification);
        const result = await callGenerated('UpdateCoreGatewayTarget', control, () =>
          control
            .getClient()
            .updateCoreGatewayTarget(
              new UpdateCoreGatewayTargetRequest()
                .withGatewayId(gatewayId)
                .withTargetId(targetId)
                .withBody(body),
            ),
        );

        if (result.success) {
          echoSuccess('Target updated successfully:');
          echoSuccess(formatOutput(result.data));
        } else {
          handleError('updating target', result);
        }
      } catch (error) {
        process.exitCode = 1;
        if (error instanceof Error && error.message === 'Invalid JSON format') {
          echoError(error.message);
        } else {
          echoError(`Unexpected error: ${error}`);
        }
      }
    });

  gateway
    .command('delete-target')
    .description('Delete a gateway target')
    .argument('<gatewayId>', 'Gateway ID', resourceId)
    .argument('<targetId>', 'Target ID', resourceId)
    .option('-k, --skip-ssl-verification', 'Skip SSL certificate verification', false)
    .action(async (gatewayId: string, targetId: string, options: Record<string, any>) => {
      try {
        echoWarning(
          `Are you sure you want to delete target ${targetId} from gateway ${gatewayId}? This action cannot be undone.`,
        );
        if (!(await confirm('Do you want to proceed?'))) {
          echoSuccess('Deletion cancelled');
          return;
        }

        const control = await getGatewayControl(!options.skipSslVerification);
        const result = await callGenerated('DeleteCoreGatewayTarget', control, () =>
          control
            .getClient()
            .deleteCoreGatewayTarget(
              new DeleteCoreGatewayTargetRequest()
                .withGatewayId(gatewayId)
                .withTargetId(targetId),
            ),
        );
        if (result.success) {
          echoSuccess('Target deleted successfully');
        } else {
          handleError('deleting target', result);
        }
      } catch (error) {
        process.exitCode = 1;
        echoError(`Unexpected error: ${error}`);
      }
    });

  gateway
    .command('get-target')
    .description('Get details of a gateway target')
    .argument('<gatewayId>', 'Gateway ID', resourceId)
    .argument('<targetId>', 'Target ID', resourceId)
    .option('-k, --skip-ssl-verification', 'Skip SSL certificate verification', false)
    .action(async (gatewayId: string, targetId: string, options: Record<string, any>) => {
      try {
        const control = await getGatewayControl(!options.skipSslVerification);
        const result = await callGenerated('ShowCoreGatewayTarget', control, () =>
          control
            .getClient()
            .showCoreGatewayTarget(
              new ShowCoreGatewayTargetRequest().withGatewayId(gatewayId).withTargetId(targetId),
            ),
        );
        if (result.success) {
          echoSuccess('Target details:');
          echoSuccess(formatOutput(result.data));
        } else {
          handleError('getting target', result);
        }
      } catch (error) {
        process.exitCode = 1;
        echoError(`Unexpected error: ${error}`);
      }
    });

  gateway
    .command('list-targets')
    .description('List gateway targets')
    .argument('<gatewayId>', 'Gateway ID', resourceId)
    .option('--limit <number>', 'Limit for pagination (default: 50, min: 1, max: 100)')
    .option('--offset <number>', 'Offset for pagination (default: 0, min: 0, max: 100000)')
    .option('-k, --skip-ssl-verification', 'Skip SSL certificate verification', false)
    .action(async (gatewayId: string, options: Record<string, any>) => {
      try {
        const { limit, offset } = validatePagination({
          limit: options.limit !== undefined ? Number(options.limit) : undefined,
          offset: options.offset !== undefined ? Number(options.offset) : undefined,
        });

        const request = new ListCoreGatewayTargetsRequest()
          .withGatewayId(gatewayId)
          .withLimit(limit)
          .withOffset(offset);

        const control = await getGatewayControl(!options.skipSslVerification);
        const result = await callGenerated('ListCoreGatewayTargets', control, () =>
          control.getClient().listCoreGatewayTargets(request),
        );
        if (result.success) {
          echoSuccess(`Total targets: ${(result.data as any)?.total ?? 0}`);
          echoSuccess('Targets:');
          echoSuccess(formatOutput((result.data as any)?.targets ?? []));
        } else {
          handleError('listing targets', result);
        }
      } catch (error) {
        process.exitCode = 1;
        echoError(`Unexpected error: ${error}`);
      }
    });

  return gateway;
}

/** Register gateway commands on an existing program. */
export function registerGatewayCommands(program: Command): void {
  program.addCommand(createGatewayCommand());
}