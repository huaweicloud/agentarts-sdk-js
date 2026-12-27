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
  /**
   * Fixed authentication mode, or a live reader consulted on every request
   * so an edit to the volatile `authType` setting reaches the next request
   * without a plugin restart.
   */
  authType?: 'API_KEY' | 'IAM' | (() => 'API_KEY' | 'IAM');
  apiKey?: string;
  /**
   * Resolves the API key per request through the credential-reference seam
   * (a DSH `credentials` service, the launch environment, or the process
   * environment). A literal {@link apiKey} wins; the reference is read again
   * on every request, so a rotated credential reaches the next request
   * without any plugin restart. Missing here is not a configuration error —
   * the request fails instead when neither source holds a key.
   */
  resolveApiKey?: () => string | undefined | Promise<string | undefined>;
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
  #authType: () => 'API_KEY' | 'IAM';
  #apiKey?: string;
  #resolveApiKey?: () => string | undefined | Promise<string | undefined>;
  #metadataCredentials?: Credentials;
  #refreshAt = 0;
  #pendingRefresh?: Promise<Credentials>;
  #fetchMetadata: (url: string, init?: RequestInit) => Promise<Response>;
  #now: () => number;

  constructor({
    authType = 'API_KEY',
    apiKey,
    resolveApiKey,
    fetchMetadata = globalThis.fetch,
    now = Date.now,
  }: CredentialProviderOptions = {}) {
    this.#fetchMetadata = fetchMetadata;
    this.#now = now;
    if (typeof authType === 'function') {
      // A live reader governs each request; an invalid value falls back to
      // API_KEY instead of failing every request after a bad edit.
      this.#authType = () => (authType() === 'IAM' ? 'IAM' : 'API_KEY');
    } else if (authType === 'IAM' || authType === 'API_KEY') {
      this.#authType = () => authType;
    } else {
      throw new Error('Session persistence authType must be API_KEY or IAM');
    }

    this.#apiKey = apiKey?.trim() || undefined;
    this.#resolveApiKey = resolveApiKey;
  }

  async getCredentials(signal?: AbortSignal): Promise<Credentials> {
    signal?.throwIfAborted();
    if (this.#authType() === 'IAM') return this.#getIamCredentials(signal);
    if (this.#apiKey !== undefined) return { authType: 'API_KEY', apiKey: this.#apiKey };
    // Per-request resolution: a rotated key reaches the next request with no
    // restart; an absent key is a request-time failure, never a fallthrough
    // to the IAM metadata path.
    const key = this.#resolveApiKey !== undefined ? (await this.#resolveApiKey())?.trim() : '';
    if (key) return { authType: 'API_KEY', apiKey: key };
    throw new Error(
      `No AgentArts memory API key: configure "apiKey" or store the credential referenced by apiKeyEnv (default ${MEMORY_API_KEY_ENV})`,
    );
  }

  async #getIamCredentials(signal?: AbortSignal): Promise<Credentials> {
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
