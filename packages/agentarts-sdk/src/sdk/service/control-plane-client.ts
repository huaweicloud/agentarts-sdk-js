/**
 * Raw management-plane channel, mirroring the Java/Python `ControlPlaneClient`.
 *
 * Assembles region, endpoint, credentials, timeout and retry once, then exposes the generated
 * `AgentArtsClient`. Management-plane calls use the generated request/response classes directly;
 * this class adds endpoint resolution, retry and failure diagnostics only.
 */

import { AgentArtsClient } from '@huaweicloud/huaweicloud-sdk-agentarts';
import { BasicCredentials, GlobalCredentials, Region } from '@huaweicloud/huaweicloud-sdk-core';
import { getControlPlaneEndpoint, getRegion } from '../utils/constant.js';
import { getLogger, type Logger } from '../utils/logging.js';
import { createCredential } from '../utils/metadata.js';
import { buildSslRequestOptions } from '../utils/http-options.js';

export interface ControlPlaneClientOptions {
  /** Region id; defaults to `getRegion()` (HUAWEICLOUD_SDK_REGION / HUAWEICLOUD_REGION / OS_REGION_NAME). */
  region?: string;
  /** Control-plane endpoint; defaults to `getControlPlaneEndpoint(region)` (AGENTARTS_CONTROL_ENDPOINT). */
  endpoint?: string;
  /** Disable TLS certificate verification (CLI `-k`). */
  ignoreSslVerification?: boolean;
  /** HTTP timeout in seconds (default 30). */
  timeoutSeconds?: number;
  /** Retry times for connection/timeout failures, 0-30 (default 0; service-side errors are not retried). */
  retryTimes?: number;
  /** Explicit credential; when omitted, prefer {@link ControlPlaneClient.create} for the provider chain. */
  credential?: BasicCredentials | GlobalCredentials;
  /** CA bundle path used when verification is enabled with a private CA. */
  caPath?: string;
  /** Pre-built generated client (tests / advanced wiring). */
  client?: AgentArtsClient;
}

const DEFAULT_TIMEOUT_SECONDS = 30;
const MAX_RETRY_TIMES = 30;

export class ControlPlaneClient {
  private readonly logger: Logger = getLogger('service.control-plane');

  readonly region: string;

  readonly endpoint: string;

  readonly timeoutSeconds: number;

  readonly retryTimes: number;

  private readonly client: AgentArtsClient;

  constructor(options: ControlPlaneClientOptions = {}) {
    this.region = options.region?.trim() || getRegion();
    this.endpoint = options.endpoint?.trim() || getControlPlaneEndpoint(this.region);

    const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      throw new Error(`timeoutSeconds must be a positive number, got ${options.timeoutSeconds}`);
    }
    this.timeoutSeconds = timeoutSeconds;

    const retryTimes = options.retryTimes ?? 0;
    if (!Number.isInteger(retryTimes) || retryTimes < 0 || retryTimes > MAX_RETRY_TIMES) {
      throw new Error(`retryTimes must be an integer between 0 and ${MAX_RETRY_TIMES}, got ${options.retryTimes}`);
    }
    this.retryTimes = retryTimes;

    if (options.client) {
      this.client = options.client;
    } else {
      const region = new Region(this.region, this.endpoint);
      const builder = AgentArtsClient.newBuilder()
        .withRegion(region)
        .withOptions({
          axiosRequestConfig: {
            timeout: Math.round(this.timeoutSeconds * 1000),
            ...(options.ignoreSslVerification
              ? buildSslRequestOptions(false).axiosRequestConfig
              : options.caPath
                ? buildSslRequestOptions(options.caPath).axiosRequestConfig
                : {}),
          },
        });
      const credential = options.credential;
      if (credential) {
        builder.withCredential(credential);
      }
      this.client = builder.build();
      ControlPlaneClient.sanitizeUpstreamHttpLogging(this.client);
    }

    this.logger.info(
      `ControlPlane ready: region=${this.region} endpoint=${this.endpoint} `
      + `timeoutSeconds=${this.timeoutSeconds} retryTimes=${this.retryTimes} `
      + `ssl=${options.ignoreSslVerification ? 'ignore' : 'verify'}`,
    );
  }

  /**
   * Build a client that resolves credentials through the SDK provider chain
   * (environment -> profile file -> instance metadata), matching the legacy
   * high-level clients, including temporary-credential security tokens and IdP inputs.
   */
  static async create(options: ControlPlaneClientOptions = {}): Promise<ControlPlaneClient> {
    if (options.client || options.credential) {
      return new ControlPlaneClient(options);
    }
    const credential = await createCredential();
    return new ControlPlaneClient({ ...options, credential });
  }

  /**
   * The upstream core logger dumps the whole failing request (headers and body, including
   * Authorization/X-Security-Token) at ERROR level. Replace it with a status-only logger so CLI
   * pipeline logs never contain credentials.
   */
  private static sanitizeUpstreamHttpLogging(client: unknown): void {
    const httpClient = (client as { hcClient?: { httpClient?: { _logger?: unknown } } })
      ?.hcClient?.httpClient;
    if (!httpClient) {
      return;
    }
    const logger = getLogger('service.control-plane.upstream');
    httpClient._logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (message: unknown, error?: { status?: unknown; requestId?: unknown }) => {
        logger.error(`${String(message)} status=${error?.status} request_id=${error?.requestId}`);
      },
      setLevel: () => undefined,
      getLevel: () => 'error',
      setName: () => undefined,
    };
  }

  /** The generated management-plane client (async; one client covers every generated method). */
  getClient(): AgentArtsClient {
    return this.client;
  }

  /**
   * Invoke one management-plane operation with retry and failure diagnostics.
   *
   * Only connection/timeout failures (no HTTP status) are retried; service-side errors are final.
   */
  async invoke<T>(operation: string, call: () => Promise<T>): Promise<T> {
    const attempts = this.retryTimes + 1;
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return await call();
      } catch (error) {
        lastError = error;
        if (!this.isRetryable(error) || attempt === attempts) {
          this.logFailure(operation, error);
          throw error;
        }
        this.logger.warning(
          `ControlPlane retry: operation=${operation} endpoint=${this.endpoint} `
          + `classification=${this.classify(error)} attempt=${attempt}/${this.retryTimes} `
          + `exception=${exceptionName(error)}`,
        );
      }
    }
    this.logFailure(operation, lastError);
    throw lastError;
  }

  private isRetryable(error: unknown): boolean {
    const classification = this.classify(error);
    return classification === 'timeout' || classification === 'connection';
  }

  private classify(error: unknown): string {
    if (httpStatus(error) !== undefined) {
      return 'service';
    }
    const code = (error as { code?: unknown } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    const timeoutCodes = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNABORTED']);
    if (typeof code === 'string' && timeoutCodes.has(code) || /timeout|timed out/i.test(message)) {
      return 'timeout';
    }
    const connectionCodes = new Set([
      'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH',
    ]);
    if (typeof code === 'string' && connectionCodes.has(code)
        || /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|network error|connect ECONN|connection (?:error|refused|reset|closed)|fetch failed/i.test(message)) {
      return 'connection';
    }
    return 'unknown';
  }

  private logFailure(operation: string, error: unknown): void {
    const classification = this.classify(error);
    if (classification === 'service') {
      this.logger.error(
        `ControlPlane call failed: operation=${operation} endpoint=${this.endpoint} `
        + `classification=service status=${httpStatus(error)} request_id=${requestId(error)} `
        + `exception=${exceptionName(error)}`,
      );
      return;
    }
    this.logger.error(
      `ControlPlane call failed: operation=${operation} endpoint=${this.endpoint} `
      + `classification=${classification} timeoutSeconds=${this.timeoutSeconds} `
      + `retryTimes=${this.retryTimes} exception=${exceptionName(error)} `
      + `message=${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function httpStatus(error: unknown): number | undefined {
  const status = (error as { httpStatusCode?: unknown } | null)?.httpStatusCode;
  return typeof status === 'number' ? status : undefined;
}

function requestId(error: unknown): string | undefined {
  const value = (error as { requestId?: unknown } | null)?.requestId;
  return typeof value === 'string' ? value : undefined;
}

function exceptionName(error: unknown): string {
  if (error instanceof Error) {
    const name = (error as { name?: string }).name;
    return name && name !== 'Error' ? name : error.constructor.name;
  }
  return typeof error;
}