import { readFileSync } from 'node:fs';
import { Agent } from 'undici';

import {
  ChunkInfo,
  ChunkListResponse,
  KnowledgeSearchResponse,
  ListCoreKnowledgeBaseDocChunksRequest,
  type ListChunksOptions,
  type ShowCoreKnowledgeBaseDocChunkRequest,
  type SearchCoreKnowledgeBaseRequest,
} from '../knowledge_base/models.js';
import { getKnowledgeBaseEndpoint, getRegion } from '../utils/constant.js';
import { createCredential } from '../utils/metadata.js';
import { encodeRfc3986, normalizeQueryParams } from '../utils/query.js';
import { SDKSigner } from '../utils/signer.js';
import { buildUserAgent } from '../utils/user-agent.js';
import { APIException } from './http-client.js';
import { sendHttpRequest } from './memory-service.js';

export interface KnowledgeBaseHttpServiceOptions {
  regionName?: string | null;
  /** Knowledge Base endpoint, optionally including a path prefix. */
  endpoint?: string | null;
  /** Request timeout in seconds. Defaults to 30. */
  timeout?: number;
  /** Default true. A string specifies the path to a CA bundle. */
  verifySsl?: boolean | string;
  /** Defaults to KB_SIGN_MODE or v11, as required by the Knowledge Base gateway. */
  signMode?: 'sdk' | 'v11' | null;
  /** Service in the control-plane V11 scope. Defaults to apic. */
  derivedService?: string;
}

export class KnowledgeBaseAPIException extends APIException {
  override name = 'KnowledgeBaseAPIException';

  get isNetworkError(): boolean {
    return this.statusCode === 0 && this.errorCode === 'NETWORK_ERROR';
  }

  get retryable(): boolean {
    return this.isNetworkError || [429, 500, 502, 503, 504].includes(this.statusCode);
  }
}

function pathId(id: string): string {
  if (typeof id !== 'string' || !id || id === '.' || id === '..') {
    throw new TypeError('Expected a non-empty knowledge base or chunk ID');
  }
  return encodeRfc3986(id);
}

async function readResponse(response: Response): Promise<Record<string, unknown>> {
  const status = response.status;
  if (status === 204) return {};
  const text = await response.text();
  if (status === 200 || status === 201) {
    const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json') {
      throw new KnowledgeBaseAPIException(
        status,
        'PARSE_ERROR',
        'Expected an application/json response',
      );
    }
    try {
      const data = JSON.parse(text);
      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        throw new TypeError('Expected a JSON object');
      }
      return data;
    } catch (cause) {
      const error = new KnowledgeBaseAPIException(
        status,
        'PARSE_ERROR',
        'Failed to parse JSON response',
      );
      error.cause = cause;
      throw error;
    }
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // Gateways may return plain text or an empty body.
  }
  throw new KnowledgeBaseAPIException(
    status,
    data?.error_code ?? 'UNKNOWN_ERROR',
    data?.error_msg ?? (text || 'HTTP ' + status),
  );
}

/** Promise-based AgentArts v1 control-plane operations. */
export class KnowledgeBaseHttpService {
  readonly regionName: string;
  readonly endpoint: string;
  readonly timeout: number;
  readonly verifySsl: boolean | string;
  private readonly derivedScope?: { regionName: string; service: string };
  private signer?: Promise<SDKSigner>;
  private dispatcher?: Agent;

  constructor(options: KnowledgeBaseHttpServiceOptions = {}) {
    this.regionName = options.regionName || getRegion();
    this.endpoint = (options.endpoint || getKnowledgeBaseEndpoint(this.regionName)).replace(
      /\/+$/,
      '',
    );
    this.timeout = options.timeout ?? 30;
    this.verifySsl = options.verifySsl ?? true;
    const mode = options.signMode ?? process.env.KB_SIGN_MODE ?? 'v11';
    if (mode === 'v11') {
      this.derivedScope = {
        regionName: this.regionName,
        service: options.derivedService ?? 'apic',
      };
    } else if (mode !== 'sdk') {
      throw new TypeError(`Unsupported sign_mode: ${mode} (expected 'sdk' or 'v11')`);
    }
  }

  get region(): string {
    return this.regionName;
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    options: { params?: Record<string, unknown>; body?: string } = {},
  ): Promise<Record<string, unknown>> {
    // Share concurrent first-use credential resolution. Allow retry after setup failure.
    this.signer ??= createCredential()
      .then((credentials) => new SDKSigner(credentials, this.derivedScope))
      .catch((error) => {
        this.signer = undefined;
        throw error;
      });
    const signer = await this.signer;
    const url = this.endpoint + '/v1/core/knowledge-bases/' + path;
    const params = normalizeQueryParams(options.params);
    const headers = await signer.sign(
      method,
      url,
      { 'Content-Type': 'application/json' },
      options.body,
      Object.entries(params),
    );
    headers['User-Agent'] = buildUserAgent('');
    // An explicitly configured trust bundle must be readable. Never silently
    // substitute the system trust store if the caller supplied a CA path.
    if (this.verifySsl !== true) {
      this.dispatcher ??= new Agent({
        connect:
          this.verifySsl === false
            ? { rejectUnauthorized: false }
            : { ca: readFileSync(this.verifySsl) },
      });
    }
    try {
      const response = await sendHttpRequest(method, url, {
        headers,
        params,
        body: options.body,
        timeoutSeconds: this.timeout,
        dispatcher: this.dispatcher,
      });
      return await readResponse(response);
    } catch (cause) {
      if (cause instanceof KnowledgeBaseAPIException) throw cause;
      const error = new KnowledgeBaseAPIException(0, 'NETWORK_ERROR', String(cause));
      error.cause = cause;
      throw error;
    }
  }

  private listChunkData(request: ListCoreKnowledgeBaseDocChunksRequest) {
    const { knowledge_base_id, ...params } = request.toDict();
    return this.request('GET', pathId(knowledge_base_id) + '/chunks', { params });
  }

  /** Python service API. Results keep the original wire keys and any extra fields. */
  async listChunks(
    knowledgeBaseId: string,
    options: ListChunksOptions = {},
  ): Promise<Record<string, unknown>> {
    return this.listChunkData(
      new ListCoreKnowledgeBaseDocChunksRequest({
        ...options,
        knowledgeBaseId,
        offset: options.offset ?? 0,
        limit: options.limit ?? 10,
      }),
    );
  }

  async getChunk(knowledgeBaseId: string, chunkId: string): Promise<Record<string, unknown>> {
    return this.request('GET', pathId(knowledgeBaseId) + '/chunks/' + pathId(chunkId));
  }

  /** Accept a wire-format body, e.g. `{ query: '...', top_k: 5 }`. */
  async search(
    knowledgeBaseId: string,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.request('POST', pathId(knowledgeBaseId) + '/search', {
      body: JSON.stringify(data),
    });
  }

  async listCoreKnowledgeBaseDocChunks(
    request: ListCoreKnowledgeBaseDocChunksRequest,
  ): Promise<ChunkListResponse> {
    return ChunkListResponse.fromDict(await this.listChunkData(request));
  }

  async showCoreKnowledgeBaseDocChunk(
    request: ShowCoreKnowledgeBaseDocChunkRequest,
  ): Promise<ChunkInfo> {
    return ChunkInfo.fromDict(await this.getChunk(request.knowledgeBaseId, request.chunkId));
  }

  async searchCoreKnowledgeBase(
    request: SearchCoreKnowledgeBaseRequest,
  ): Promise<KnowledgeSearchResponse> {
    const result = await this.search(request.knowledgeBaseId, request.body.toDict());
    return KnowledgeSearchResponse.fromDict(result);
  }

  async close(): Promise<void> {
    const dispatcher = this.dispatcher;
    this.dispatcher = undefined;
    this.signer = undefined;
    await dispatcher?.close();
  }
}

/** Matches the Python async service entry point while sharing the Node transport. */
export class AsyncKnowledgeBaseHttpService extends KnowledgeBaseHttpService {
  aclose(): Promise<void> {
    return this.close();
  }
}
