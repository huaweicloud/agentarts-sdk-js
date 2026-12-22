import {
  KnowledgeBaseHttpService,
  type KnowledgeBaseHttpServiceOptions,
} from '../service/knowledge-base-service.js';
import { getRegion } from '../utils/constant.js';
import {
  SearchCoreKnowledgeBaseRequestBody,
  type ListChunksOptions,
  type SearchOptions,
  ChunkInfo,
  ChunkListResponse,
  KnowledgeSearchResponse,
} from './models.js';

export type KnowledgeBaseClientOptions = KnowledgeBaseHttpServiceOptions;

/** Read document chunks and search a Huawei Cloud AgentArts knowledge base. */
export class KnowledgeBaseClient {
  readonly regionName: string;
  private readonly options: KnowledgeBaseClientOptions;
  private service?: KnowledgeBaseHttpService;

  constructor(options: KnowledgeBaseClientOptions = {}) {
    this.regionName = options.regionName || getRegion();
    this.options = { ...options, regionName: this.regionName };
  }

  private get http(): KnowledgeBaseHttpService {
    return (this.service ??= new KnowledgeBaseHttpService(this.options));
  }

  async listChunks(
    knowledgeBaseId: string,
    options: ListChunksOptions = {},
  ): Promise<ChunkListResponse> {
    return ChunkListResponse.fromDict(await this.http.listChunks(knowledgeBaseId, options));
  }

  async getChunk(knowledgeBaseId: string, chunkId: string): Promise<ChunkInfo> {
    return ChunkInfo.fromDict(await this.http.getChunk(knowledgeBaseId, chunkId));
  }

  async search(
    knowledgeBaseId: string,
    query: string,
    options: SearchOptions = {},
  ): Promise<KnowledgeSearchResponse> {
    const body = new SearchCoreKnowledgeBaseRequestBody({ ...options, query });
    return KnowledgeSearchResponse.fromDict(await this.http.search(knowledgeBaseId, body.toDict()));
  }

  async close(): Promise<void> {
    const service = this.service;
    this.service = undefined;
    await service?.close();
  }
}

/** Both Python entry points are non-blocking in Node.js. */
export class AsyncKnowledgeBaseClient extends KnowledgeBaseClient {
  aclose(): Promise<void> {
    return this.close();
  }
}
