/** Wire names follow the AgentArts v1 knowledge base OpenAPI models. */
type JsonDict = Record<string, any>;

function omitNulls(fields: JsonDict): JsonDict {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null));
}

export interface ListChunksOptions {
  docId?: string | null;
  chunkText?: string | null;
  chunkTitle?: string | null;
  chunkId?: string | null;
  /** Offset from 0 to 10000. The high-level client defaults to 0. */
  offset?: number;
  /** Page size from 1 to 1000. The high-level client defaults to 10. */
  limit?: number;
}

export interface SearchOptions {
  /** Number of candidates to retrieve, 1–1000. */
  topK?: number | null;
  /** Score threshold applied after topK, 0–1. */
  minScore?: number | null;
  rerank?: boolean | null;
}

export class ListCoreKnowledgeBaseDocChunksRequest {
  knowledgeBaseId: string;
  docId?: string | null;
  chunkText?: string | null;
  chunkTitle?: string | null;
  chunkId?: string | null;
  offset?: number;
  limit?: number;

  constructor(init: ListChunksOptions & { knowledgeBaseId: string }) {
    this.knowledgeBaseId = init.knowledgeBaseId;
    Object.assign(this, init);
  }

  toDict(): JsonDict {
    return omitNulls({
      knowledge_base_id: this.knowledgeBaseId,
      doc_id: this.docId,
      chunk_text: this.chunkText,
      chunk_title: this.chunkTitle,
      chunk_id: this.chunkId,
      offset: this.offset,
      limit: this.limit,
    });
  }
}

export class ShowCoreKnowledgeBaseDocChunkRequest {
  knowledgeBaseId: string;
  chunkId: string;

  constructor(init: { knowledgeBaseId: string; chunkId: string }) {
    this.knowledgeBaseId = init.knowledgeBaseId;
    this.chunkId = init.chunkId;
  }

  toDict(): JsonDict {
    return { knowledge_base_id: this.knowledgeBaseId, chunk_id: this.chunkId };
  }
}

export class SearchCoreKnowledgeBaseRequestBody {
  query: string;
  topK?: number | null;
  minScore?: number | null;
  rerank?: boolean | null;

  constructor(init: SearchOptions & { query: string }) {
    this.query = init.query;
    this.topK = init.topK;
    this.minScore = init.minScore;
    this.rerank = init.rerank;
  }

  toDict(): JsonDict {
    return omitNulls({
      query: this.query,
      top_k: this.topK,
      min_score: this.minScore,
      rerank: this.rerank,
    });
  }
}

export class SearchCoreKnowledgeBaseRequest {
  knowledgeBaseId: string;
  body: SearchCoreKnowledgeBaseRequestBody;

  constructor(init: { knowledgeBaseId: string; body: SearchOptions & { query: string } }) {
    this.knowledgeBaseId = init.knowledgeBaseId;
    this.body = new SearchCoreKnowledgeBaseRequestBody(init.body);
  }

  toDict(): JsonDict {
    return { knowledge_base_id: this.knowledgeBaseId, body: this.body.toDict() };
  }
}

export class ChunkInfo {
  id = '';
  title: string | null = null;
  docId: string | null = null;
  docName: string | null = null;
  chunkText: string | null = null;
  createdAt: string | null = null;
  updatedAt: string | null = null;

  constructor(init?: Partial<ChunkInfo>) {
    Object.assign(this, init);
  }

  static fromDict(data: JsonDict = {}): ChunkInfo {
    return new ChunkInfo({
      id: data.id ?? '',
      title: data.title ?? null,
      docId: data.doc_id ?? null,
      docName: data.doc_name ?? null,
      chunkText: data.chunk_text ?? null,
      createdAt: data.created_at ?? null,
      updatedAt: data.updated_at ?? null,
    });
  }

  toDict(): JsonDict {
    return omitNulls({
      id: this.id,
      title: this.title,
      doc_id: this.docId,
      doc_name: this.docName,
      chunk_text: this.chunkText,
      created_at: this.createdAt,
      updated_at: this.updatedAt,
    });
  }
}

export class ChunkListResponse {
  items: ChunkInfo[] = [];
  total = 0;

  constructor(init?: Partial<ChunkListResponse>) {
    Object.assign(this, init);
  }

  static fromDict(data: JsonDict = {}): ChunkListResponse {
    return new ChunkListResponse({
      items: (data.items ?? []).map(ChunkInfo.fromDict),
      total: data.total ?? 0,
    });
  }

  toDict(): JsonDict {
    return { items: this.items.map((item) => item.toDict()), total: this.total };
  }
}

export class SearchHit {
  docId: string | null = null;
  chunkId: string | null = null;
  title: string | null = null;
  chunkText: string | null = null;
  updateDateTime: string | null = null;
  docType: string | null = null;
  filePath: string | null = null;
  category: string | null = null;
  tags: string[] | null = null;
  score: number | null = null;
  subtitle: string | null = null;
  repoId: string | null = null;
  imageIds: string[] | null = null;
  imagePaths: string[] | null = null;

  constructor(init?: Partial<SearchHit>) {
    Object.assign(this, init);
  }

  static fromDict(data: JsonDict = {}): SearchHit {
    return new SearchHit({
      docId: data.doc_id ?? null,
      chunkId: data.chunk_id ?? null,
      title: data.title ?? null,
      chunkText: data.chunk_text ?? null,
      updateDateTime: data.update_date_time ?? null,
      docType: data.doc_type ?? null,
      filePath: data.file_path ?? null,
      category: data.category ?? null,
      tags: data.tags ?? null,
      score: data.score ?? null,
      subtitle: data.subtitle ?? null,
      repoId: data.repo_id ?? null,
      imageIds: data.image_ids ?? null,
      imagePaths: data.image_paths ?? null,
    });
  }

  toDict(): JsonDict {
    return omitNulls({
      doc_id: this.docId,
      chunk_id: this.chunkId,
      title: this.title,
      chunk_text: this.chunkText,
      update_date_time: this.updateDateTime,
      doc_type: this.docType,
      file_path: this.filePath,
      category: this.category,
      tags: this.tags,
      score: this.score,
      subtitle: this.subtitle,
      repo_id: this.repoId,
      image_ids: this.imageIds,
      image_paths: this.imagePaths,
    });
  }
}

export class KnowledgeSearchResponse {
  searchResultList: SearchHit[] = [];
  total = 0;

  constructor(init?: Partial<KnowledgeSearchResponse>) {
    Object.assign(this, init);
  }

  static fromDict(data: JsonDict = {}): KnowledgeSearchResponse {
    return new KnowledgeSearchResponse({
      searchResultList: (data.search_result_list ?? []).map(SearchHit.fromDict),
      total: data.total ?? 0,
    });
  }

  toDict(): JsonDict {
    return {
      search_result_list: this.searchResultList.map((hit) => hit.toDict()),
      total: this.total,
    };
  }
}

// The v1 detail response and each element of the list share the same schema.
export {
  ChunkInfo as CoreKnowledgeBaseDocChunkInfo,
  ChunkInfo as ShowCoreKnowledgeBaseDocChunkResponse,
  ChunkListResponse as ListCoreKnowledgeBaseDocChunksResponse,
  SearchHit as CoreKnowledgeBaseChatReferenceInfo,
  KnowledgeSearchResponse as SearchCoreKnowledgeBaseResponse,
};
