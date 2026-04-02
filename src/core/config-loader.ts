import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

export interface EmbeddingConfig {
  provider: 'onnx' | 'api';
  model: string;
  quantization: string;
  baseUrl: string | null;
  apiKey: string | null;
  rpm: number;
}

export interface SearchConfig {
  defaultMode: 'hybrid' | 'semantic' | 'fulltext' | 'title';
  defaultLimit: number;
}

export interface FiltersConfig {
  fields: string[];
}

export interface ChunkingConfig {
  mode: 'auto' | 'whole-doc' | 'heading' | 'sliding';
  wholeDocThreshold: number;
  frontmatterFields: string[];
  overlap: number;
  minLength: number;
}

export interface VaultSearchConfig {
  vaultPath: string | null;
  dbPath: string;
  modelsPath: string;
  configDir: string;
  embedding: EmbeddingConfig;
  search: SearchConfig;
  filters: FiltersConfig;
  chunking: ChunkingConfig;
  ignorePatterns: string[];
  rerankerModel: string;
  batchSize: number;
  debounce: number;
  embeddingRetryInterval: number;
  contexts: Record<string, string>;
}

const DEFAULTS: VaultSearchConfig = {
  vaultPath: null,
  dbPath: '',  // computed from configDir
  modelsPath: '', // computed from configDir
  configDir: '',
  embedding: {
    provider: 'onnx',
    model: 'nomic-ai/modernbert-embed-base',
    quantization: 'int8',
    baseUrl: null,
    apiKey: null,
    rpm: 0,
  },
  search: { defaultMode: 'hybrid', defaultLimit: 10 },
  filters: { fields: [] },
  chunking: {
    mode: 'auto',
    wholeDocThreshold: 0,
    frontmatterFields: ['sub', 'tags', 'keywords'],
    overlap: 64,
    minLength: 50,
  },
  ignorePatterns: ['.obsidian/**', 'templates/**', '*.canvas'],
  rerankerModel: 'onnx-community/bge-reranker-v2-m3-ONNX',
  batchSize: 10,
  debounce: 30_000,
  embeddingRetryInterval: 30,
  contexts: {},
};

function readConfigFile(configDir: string): Partial<VaultSearchConfig> {
  const configPath = join(configDir, 'config.json');
  if (!existsSync(configPath)) return {};
  try {
    return JSON.parse(readFileSync(configPath, 'utf-8'));
  } catch {
    console.warn(`[config] Failed to parse ${configPath}, using defaults`);
    return {};
  }
}

function readEnvVars(): Partial<VaultSearchConfig> {
  const result: any = {};

  // VS_ prefix (preferred)
  const vs = (key: string) => process.env[`VS_${key}`];
  // Legacy fallbacks
  const legacy = (key: string) => process.env[key];

  const vaultPath = vs('VAULT_PATH') ?? legacy('VAULT_PATH');
  if (vaultPath) result.vaultPath = vaultPath;

  const dbPath = vs('DB_PATH') ?? legacy('DB_PATH');
  if (dbPath) result.dbPath = dbPath;

  const provider = vs('EMBEDDING_PROVIDER');
  const model = vs('MODEL') ?? vs('EMBEDDING_MODEL') ?? legacy('OPENAI_EMBEDDING_MODEL');
  const baseUrl = vs('EMBEDDING_BASE_URL') ?? legacy('OPENAI_BASE_URL');
  const apiKey = vs('EMBEDDING_API_KEY') ?? legacy('OPENAI_API_KEY');
  const rpm = vs('RPM') ?? legacy('EMBEDDING_RPM');

  if (provider || model || baseUrl || apiKey || rpm) {
    result.embedding = {};
    if (provider) result.embedding.provider = provider;
    if (model) result.embedding.model = model;
    if (baseUrl) result.embedding.baseUrl = baseUrl;
    if (apiKey) result.embedding.apiKey = apiKey;
    if (rpm) result.embedding.rpm = parseInt(rpm, 10);
  }

  const filterFields = vs('FILTER_FIELDS');
  if (filterFields) {
    result.filters = { fields: filterFields.split(',').map((s: string) => s.trim()).filter(Boolean) };
  }

  const chunkMode = vs('CHUNKING_MODE') ?? legacy('CHUNKING_MODE');
  if (chunkMode) {
    result.chunking = { ...(result.chunking || {}), mode: chunkMode };
  }

  const ignorePatterns = vs('IGNORE_PATTERNS') ?? legacy('OBSIDIAN_IGNORE_PATTERNS');
  if (ignorePatterns) {
    result.ignorePatterns = ignorePatterns.split(',').map((s: string) => s.trim()).filter(Boolean);
  }

  const retryInterval = vs('EMBEDDING_RETRY_INTERVAL') ?? legacy('EMBEDDING_RETRY_INTERVAL');
  if (retryInterval) result.embeddingRetryInterval = parseInt(retryInterval, 10);

  return result;
}

function deepMerge(target: any, source: any): any {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    if (source[key] != null && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      result[key] = deepMerge(result[key] ?? {}, source[key]);
    } else if (source[key] !== undefined) {
      result[key] = source[key];
    }
  }
  return result;
}

export interface LoadConfigOptions {
  configDir?: string;
  cliOverrides?: Partial<VaultSearchConfig>;
}

export function loadConfig(opts?: LoadConfigOptions): VaultSearchConfig {
  const configDir = opts?.configDir ?? join(os.homedir(), '.vault-search');

  // Layer 4: defaults
  let config = { ...DEFAULTS, configDir };
  config.dbPath = join(configDir, 'data', 'vault-search.db');
  config.modelsPath = join(configDir, 'models');

  // Layer 3: config file
  const fileConfig = readConfigFile(configDir);
  config = deepMerge(config, fileConfig);

  // Layer 2: env vars
  const envConfig = readEnvVars();
  config = deepMerge(config, envConfig);

  // Auto-detect provider: if baseUrl is set but provider isn't explicitly 'onnx', assume 'api'
  if (config.embedding.baseUrl && !process.env.VS_EMBEDDING_PROVIDER && !fileConfig.embedding?.provider) {
    config.embedding.provider = 'api';
  }

  // Layer 1: CLI overrides
  if (opts?.cliOverrides) {
    config = deepMerge(config, opts.cliOverrides);
  }

  return config;
}
