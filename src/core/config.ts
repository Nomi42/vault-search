import { loadConfig, type VaultSearchConfig, type LoadConfigOptions } from './config-loader.js';

let _config: VaultSearchConfig | null = null;

export function initConfig(opts?: LoadConfigOptions): VaultSearchConfig {
  _config = loadConfig(opts);
  return _config;
}

export function getConfig(): VaultSearchConfig {
  if (!_config) _config = loadConfig();
  return _config;
}

/** Reset cached config (for testing only). Next getConfig() call will reload. */
export function resetConfig(): void {
  _config = null;
}

/** Legacy config shape — preserved for backward compatibility via Proxy */
export interface LegacyConfig {
  vaultPath: string;
  dbPath: string;
  apiKey: string | undefined;
  apiBaseUrl: string;
  apiModel: string;
  embeddingRpm: number;
  embeddingRetryInterval: number;
  chunkingMode: 'auto' | 'whole-doc' | 'heading' | 'sliding';
  chunkWholeDocThreshold: number;
  chunkFrontmatterFields: string[];
  ignorePatterns: string[];
  rerankerModel: string;
  chunkContextFallback: number;
  chunkOverlap: number;
  chunkMinLength: number;
  chunkHeadingLevel: number;
  batchSize: number;
  debounce: number;
  filterFields: string[];
  modelsPath: string;
}

// Backward-compatible alias (many files import `config`)
export const config: LegacyConfig = new Proxy({} as LegacyConfig, {
  get(_target, prop: string) {
    const c = getConfig();
    switch (prop) {
      case 'vaultPath': {
        const v = c.vaultPath;
        if (!v) throw new Error('VAULT_PATH environment variable is required');
        return v;
      }
      case 'dbPath': return c.dbPath;
      case 'apiKey': return c.embedding.apiKey ?? undefined;
      case 'apiBaseUrl': return c.embedding.baseUrl ?? 'https://api.openai.com/v1';
      case 'apiModel': return c.embedding.model;
      case 'embeddingRpm': return c.embedding.rpm;
      case 'embeddingRetryInterval': return c.embeddingRetryInterval;
      case 'chunkingMode': return c.chunking.mode;
      case 'chunkWholeDocThreshold': return c.chunking.wholeDocThreshold;
      case 'chunkFrontmatterFields': return c.chunking.frontmatterFields;
      case 'ignorePatterns': return c.ignorePatterns;
      case 'rerankerModel': return c.rerankerModel;
      case 'chunkContextFallback': return 512;
      case 'chunkOverlap': return c.chunking.overlap;
      case 'chunkMinLength': return c.chunking.minLength;
      case 'chunkHeadingLevel': return 0;
      case 'batchSize': return c.batchSize;
      case 'debounce': return c.debounce;
      case 'filterFields': return c.filters.fields;
      case 'modelsPath': return c.modelsPath;
      default: return (c as any)[prop];
    }
  },
});
