/**
 * vault-search SDK — programmatic API for searching Obsidian vaults.
 *
 * Usage:
 * ```ts
 * import { createVaultSearch } from 'vault-search';
 *
 * const vs = await createVaultSearch({ vaultPath: '/path/to/vault' });
 * const results = await vs.search({ query: 'machine learning' });
 * await vs.close();
 * ```
 */

import { initConfig, resetConfig } from './core/config.js';
import { closeDb, getStats, getStoredEmbeddingDim, getStoredModel } from './core/db.js';
import { getContextLength } from './core/embedder.js';
import { indexFile, indexVaultSync } from './core/indexer.js';
import { search as coreSearch, readNotes } from './core/searcher.js';
import { initCore, initEmbedding, startServices, stopServices, type App } from './lifecycle.js';
import type { SearchResult, ReadResult } from './core/search/types.js';
import { join } from 'node:path';

// ── Public types ──────────────────────────────────────────────────────────

export interface VaultSearchOptions {
  /** Absolute path to the Obsidian vault directory. */
  vaultPath: string;
  /** Path to the SQLite database file. Defaults to ~/.vault-search/data/vault-search.db */
  dbPath?: string;
  /** Embedding provider: local ONNX or remote API. Defaults to 'onnx'. */
  embeddingProvider?: 'onnx' | 'api';
  /** Embedding model name. */
  embeddingModel?: string;
  /** Base URL for embedding API (when provider is 'api'). */
  embeddingBaseUrl?: string;
  /** API key for embedding API (when provider is 'api'). */
  embeddingApiKey?: string;
  /** Glob patterns for files to ignore during indexing. */
  ignorePatterns?: string[];
  /** Frontmatter fields to index for filtering. */
  filterFields?: string[];
}

export interface SearchOptions {
  /** Text search query. */
  query?: string;
  /** Multi-query fan-out: 2-4 reformulations of the same question for better recall. */
  queries?: string[];
  /** Note path for semantic similarity or graph traversal. */
  path?: string;
  /** Search mode (default: 'hybrid'). */
  mode?: 'hybrid' | 'semantic' | 'fulltext' | 'title';
  /** Maximum number of results (default: 10). */
  limit?: number;
  /** Minimum score threshold 0..1 (default: 0). */
  threshold?: number;
  /** Limit search to subfolder(s). Prefix with "-" to exclude. */
  scope?: string | string[];
  /** Filter by tag(s). Prefix with "-" to exclude. */
  tag?: string | string[];
  /** Filter by frontmatter fields (key=value exact match). */
  filter?: Record<string, string>;
  /** Enable graph traversal from path. */
  related?: boolean;
  /** Max traversal depth for related mode (default: 1). */
  depth?: number;
  /** Direction for related mode (default: 'both'). */
  direction?: 'outgoing' | 'backlinks' | 'both';
  /** Max snippet length in characters (default: 300). */
  snippetLength?: number;
  /** Enable cross-encoder re-ranking (hybrid mode only). */
  rerank?: boolean;
}

export interface ReindexOptions {
  /** Relative path to a specific file. Omit to reindex the whole vault. */
  path?: string;
  /** Force reindex even if files are unchanged. */
  force?: boolean;
}

export interface ReindexResult {
  indexed: number;
  skipped: number;
  errors: number;
}

export interface StatusResult {
  vault: string;
  total: number;
  indexed: number;
  chunks: number;
  embedded: number;
  pending: number;
  failed: number;
  model: string | null;
  embeddingDim: number | null;
  contextLength: number;
  dbSizeMb: number | null;
}

export { SearchResult, ReadResult };

export interface VaultSearch {
  /** Search the vault using text queries, semantic similarity, or graph traversal. */
  search(options: SearchOptions): Promise<SearchResult[]>;
  /** Read one or more notes by vault-relative path. */
  read(paths: string | string[]): Promise<ReadResult[]>;
  /** Reindex a specific file or the entire vault. */
  reindex(options?: ReindexOptions): Promise<ReindexResult>;
  /** Get indexing status and configuration. */
  status(): Promise<StatusResult>;
  /** Shut down background services and close the database. */
  close(): Promise<void>;
}

// ── Factory ───────────────────────────────────────────────────────────────

/**
 * Create a VaultSearch instance. Initializes the database, embedding model,
 * and background indexing/watcher services.
 *
 * Call `.close()` when done to release resources.
 */
export async function createVaultSearch(options: VaultSearchOptions): Promise<VaultSearch> {
  // Build config overrides from SDK options
  const cliOverrides: Record<string, unknown> = {
    vaultPath: options.vaultPath,
  };

  if (options.dbPath) {
    cliOverrides.dbPath = options.dbPath;
  }

  const embedding: Record<string, unknown> = {};
  if (options.embeddingProvider) embedding.provider = options.embeddingProvider;
  if (options.embeddingModel) embedding.model = options.embeddingModel;
  if (options.embeddingBaseUrl) embedding.baseUrl = options.embeddingBaseUrl;
  if (options.embeddingApiKey) embedding.apiKey = options.embeddingApiKey;
  if (Object.keys(embedding).length > 0) cliOverrides.embedding = embedding;

  if (options.ignorePatterns) cliOverrides.ignorePatterns = options.ignorePatterns;
  if (options.filterFields) cliOverrides.filters = { fields: options.filterFields };

  // Initialize config with SDK overrides (bypasses env vars for explicit options)
  resetConfig();
  initConfig({ cliOverrides: cliOverrides as any });

  // Initialize core (DB, directories)
  initCore();

  // Initialize embeddings
  const embeddingAvailable = await initEmbedding();

  // Perform initial synchronous indexing so vault data is available immediately
  await indexVaultSync(false, 'SDK: indexing vault...');

  // Start background services (watcher, retry timer) for ongoing changes
  const app = await startServices(embeddingAvailable);

  const contextLength = await getContextLength();

  let closed = false;

  return {
    async search(opts: SearchOptions): Promise<SearchResult[]> {
      if (closed) throw new Error('VaultSearch instance has been closed');

      const notePath = opts.path;
      const singleQuery = opts.query ?? '';
      const extraQueries = opts.queries ?? [];
      const allQueries = [singleQuery, ...extraQueries].filter(Boolean);
      const inputStr = notePath ?? allQueries[0] ?? '';

      return coreSearch(inputStr, {
        mode: opts.mode,
        scope: opts.scope,
        limit: opts.limit,
        threshold: opts.threshold,
        tag: opts.tag,
        related: opts.related,
        depth: opts.depth,
        direction: opts.direction,
        snippetLength: opts.snippetLength,
        rerank: opts.rerank,
        notePath,
        queries: allQueries.length > 1 ? allQueries : undefined,
        filter: opts.filter,
      });
    },

    read(paths: string | string[]): Promise<ReadResult[]> {
      if (closed) throw new Error('VaultSearch instance has been closed');

      const pathsArray = Array.isArray(paths) ? paths : [paths];
      return Promise.resolve(readNotes(pathsArray, { related: true }));
    },

    async reindex(opts?: ReindexOptions): Promise<ReindexResult> {
      if (closed) throw new Error('VaultSearch instance has been closed');

      if (opts?.path) {
        const { getConfig } = await import('./core/config.js');
        const fullPath = join(getConfig().vaultPath!, opts.path);
        const status = await indexFile(fullPath, contextLength, Boolean(opts.force));
        if (status === 'indexed') return { indexed: 1, skipped: 0, errors: 0 };
        if (status === 'skipped') return { indexed: 0, skipped: 1, errors: 0 };
        return { indexed: 0, skipped: 0, errors: 1 };
      }

      const result = await indexVaultSync(Boolean(opts?.force));
      return {
        indexed: result.indexed,
        skipped: result.skipped,
        errors: result.errors.length,
      };
    },

    async status(): Promise<StatusResult> {
      if (closed) throw new Error('VaultSearch instance has been closed');

      const stats = getStats();
      return {
        vault: options.vaultPath,
        total: stats.total,
        indexed: stats.indexed,
        chunks: stats.chunks,
        embedded: stats.embedded,
        pending: stats.pendingChunks,
        failed: stats.failedChunks,
        model: stats.embeddingModel,
        embeddingDim: stats.embeddingDim,
        contextLength,
        dbSizeMb:
          stats.dbSizeBytes !== null
            ? Math.round((stats.dbSizeBytes / 1024 / 1024) * 10) / 10
            : null,
      };
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await stopServices(app);
      closeDb();
    },
  };
}
