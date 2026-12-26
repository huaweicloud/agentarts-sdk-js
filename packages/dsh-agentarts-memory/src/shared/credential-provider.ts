import { addAbortListener } from 'node:events';

export const MEMORY_API_KEY_ENV = 'HUAWEICLOUD_SDK_MEMORY_API_KEY';

const METADATA_CREDENTIALS_URL = 'http://169.254.169.254/v1/metadata/securitykey';
const METADATA_TIMEOUT_MS = 3000;
const REFRESH_BEFORE_EXPIRY_MS = 60_000;

/** Credentials resolved for one request. */
export interface Credentials {
  authType: 'API_KEY' | 'IAM';
  apiKey?: string;
  ak?: string;
  sk?: string;
  securityToken?: string;
}

/** Constructor options of {@link CredentialProvider}. */
export interface CredentialProviderOptions {
  authType?: 'API_KEY' | 'IAM';
  apiKey?: string;
  allowLocalFallback?: boolean;
  env?: Record<string, string | undefined>;
  fetchMetadata?: (url: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
}

/** The metadata response of the AgentArts runtime credential service. */
interface MetadataCredentials {
  access?: unknown;
  secret?: unknown;
  securitytoken?: unknown;
  expires_at?: unknown;
}

function nonemptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** API-Key or IAM credentials for the AgentArts memory data plane. */
export class CredentialProvider {
  #apiKeyCredentials?: Credentials;
  #metadataCredentials?: Credentials;
  #refreshAt = 0;
  #pendingRefresh?: Promise<Credentials>;
  #fetchMetadata: (url: string, init?: RequestInit) => Promise<Response>;
  #now: () => number;

  constructor({
    authType = 'API_KEY',
    apiKey,
    allowLocalFallback,
    env = process.env,
    fetchMetadata = globalThis.fetch,
    now = Date.now,
  }: CredentialProviderOptions = {}) {
    this.#fetchMetadata = fetchMetadata;
    this.#now = now;
    if (authType === 'IAM') return;
    if (authType !== 'API_KEY')
      throw new Error('Session persistence authType must be API_KEY or IAM');

    const key =
      apiKey?.trim() ||
      env[MEMORY_API_KEY_ENV]?.trim() ||
      (allowLocalFallback ? 'local-prototype' : undefined);
    if (!key) throw new Error(`Set ${MEMORY_API_KEY_ENV} for the AgentArts memory endpoint`);
    this.#apiKeyCredentials = { authType, apiKey: key };
  }

  async getCredentials(signal?: AbortSignal): Promise<Credentials> {
    signal?.throwIfAborted();
    if (this.#apiKeyCredentials) return this.#apiKeyCredentials;
    if (this.#metadataCredentials && this.#now() < this.#refreshAt)
      return this.#metadataCredentials;

    // Share the refresh between requests. Cancelling a waiter leaves it running for the others.
    const refresh = (this.#pendingRefresh ??= this.#refreshMetadataCredentials().finally(() => {
      this.#pendingRefresh = undefined;
    }));
    if (!signal) return refresh;

    let cancel!: (reason: unknown) => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = reject;
    });
    const listener = addAbortListener(signal, () => cancel(signal.reason));
    try {
      return await Promise.race([refresh, cancelled]);
    } finally {
      listener[Symbol.dispose]();
    }
  }

  async #refreshMetadataCredentials(): Promise<Credentials> {
    let response: Response;
    try {
      response = await this.#fetchMetadata(METADATA_CREDENTIALS_URL, {
        redirect: 'error',
        signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
      });
    } catch {
      throw new Error('Unable to reach the AgentArts runtime metadata service');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`AgentArts runtime metadata request failed with HTTP ${response.status}`);
    }

    let metadata: MetadataCredentials;
    try {
      metadata = (await response.json()) as MetadataCredentials;
    } catch {
      throw new Error('AgentArts runtime metadata returned invalid credential JSON');
    }
    const ak = nonemptyString(metadata?.access);
    const sk = nonemptyString(metadata?.secret);
    const securityToken = nonemptyString(metadata?.securitytoken);
    const expiresAt = Date.parse(nonemptyString(metadata?.expires_at));
    const remaining = expiresAt - this.#now();
    if (!ak || !sk || !securityToken || !Number.isFinite(expiresAt) || remaining <= 0) {
      throw new Error('AgentArts runtime metadata returned incomplete or expired credentials');
    }

    this.#refreshAt = expiresAt - Math.min(REFRESH_BEFORE_EXPIRY_MS, remaining / 2);
    this.#metadataCredentials = { authType: 'IAM', ak, sk, securityToken };
    return this.#metadataCredentials;
  }
}
