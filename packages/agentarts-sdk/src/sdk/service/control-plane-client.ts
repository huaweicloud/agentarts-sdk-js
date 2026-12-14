/**
 * Raw management-plane channel, mirroring the Java/Python `ControlPlaneClient`.
 *
 * Assembles region, endpoint, credentials, timeout and retry once, then exposes the generated
 * `AgentArtsClient`. Management-plane calls use the generated request/response classes directly;
 * this class adds endpoint resolution, retry and failure diagnostics only.
 */

import { AgentArtsClient } from '@huaweicloud/huaweicloud-sdk-agentarts';
import { BasicCredentials, GlobalCredentials, Region } from '@huaweicloud/huaweicloud-sdk-core';
import { Agent as HttpsAgent } from 'node:https';
import { getControlPlaneEndpoint, getRegion } from '../utils/constant.js';
import { getLogger, type Logger } from '../utils/logging.js';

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
  /** Explicit credential; when omitted the core SDK resolves AK/SK from the environment. */
  credential?: BasicCredentials | GlobalCredentials;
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
              ? { httpsAgent: new HttpsAgent({ rejectUnauthorized: false }) }
              : {}),
          },
        });
      const credential = options.credential
        ?? (process.env.HUAWEICLOUD_SDK_AK && process.env.HUAWEICLOUD_SDK_SK
          ? new BasicCredentials()
              .withAk(process.env.HUAWEICLOUD_SDK_AK)
              .withSk(process.env.HUAWEICLOUD_SDK_SK)
          : undefined);
      if (credential) {
        builder.withCredential(credential);
      }
      this.client = builder.build();
    }

    this.logger.info(
      `ControlPlane ready: region=${this.region} endpoint=${this.endpoint} `
      + `timeoutSeconds=${this.timeoutSeconds} retryTimes=${this.retryTimes} `
      + `ssl=${options.ignoreSslVerification ? 'ignore' : 'verify'}`,
    );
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
    const status = httpStatus(error);
    return status === undefined;
  }

  private classify(error: unknown): string {
    if (httpStatus(error) !== undefined) {
      return 'service';
    }
    const message = error instanceof Error ? error.message : String(error);
    return /timeout|timed out/i.test(message) ? 'timeout' : 'connection';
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