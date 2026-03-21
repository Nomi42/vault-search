import path from 'node:path';

export const config = {
  // Vault
  get vaultPath(): string {
    const v = process.env.VAULT_PATH;
    if (!v) throw new Error('VAULT_PATH environment variable is required');
    return v;
  },

  // Database — separate from vault
  get dbPath(): string {
    return process.env.DB_PATH ?? path.join(this.vaultPath, '.vault-search.db');
  },

  // Embedding API
  get apiKey(): string | undefined {
    return process.env.OPENAI_API_KEY;
  },
  get apiBaseUrl(): string {
    return process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
  },
  get apiModel(): string {
    return process.env.OPENAI_EMBEDDING_MODEL ?? 'text-embedding-3-small';
  },

  // Rate limiting
  get embeddingRpm(): number {
    return parseInt(process.env.EMBEDDING_RPM ?? '60', 10);
  },
  get embeddingRetryInterval(): number {
    return parseInt(process.env.EMBEDDING_RETRY_INTERVAL ?? '30', 10);
  },

  // Chunking
  get chunkingMode(): 'auto' | 'whole-doc' | 'heading' | 'sliding' {
    return (process.env.CHUNKING_MODE as any) ?? 'auto';
  },
  get chunkWholeDocThreshold(): number {
    const v = process.env.CHUNK_WHOLE_DOC_THRESHOLD;
    return v ? parseInt(v, 10) : 0; // 0 = use model context length as threshold
  },
  get chunkFrontmatterFields(): string[] {
    return (process.env.CHUNK_FRONTMATTER_FIELDS ?? 'sub,tags,keywords')
      .split(',').map(s => s.trim()).filter(Boolean);
  },

  // Ignore patterns
  get ignorePatterns(): string[] {
    return (process.env.OBSIDIAN_IGNORE_PATTERNS ?? '.obsidian/**,templates/**,*.canvas')
      .split(',').map(s => s.trim()).filter(Boolean);
  },

  // Reranker
  get rerankerModel(): string {
    return process.env.RERANKER_MODEL ?? 'onnx-community/bge-reranker-v2-m3-ONNX';
  },

  // Internal defaults
  chunkContextFallback: 512,
  chunkOverlap: 64,
  chunkMinLength: 50,
  chunkHeadingLevel: 0,
  batchSize: 10,
  debounce: 30_000,
};
