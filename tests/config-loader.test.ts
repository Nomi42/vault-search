// tests/config-loader.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { loadConfig, type VaultSearchConfig } from '../src/core/config-loader.js';
import { writeFileSync, mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import os from 'os';

describe('loadConfig', () => {
  const tmpDir = join(os.tmpdir(), 'vs-config-test');
  const configPath = join(tmpDir, 'config.json');

  beforeEach(() => {
    mkdirSync(tmpDir, { recursive: true });
    // Clear VS_ env vars
    Object.keys(process.env).filter(k => k.startsWith('VS_')).forEach(k => delete process.env[k]);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    Object.keys(process.env).filter(k => k.startsWith('VS_')).forEach(k => delete process.env[k]);
  });

  it('returns defaults when no config file or env vars', () => {
    const cfg = loadConfig({ configDir: tmpDir });
    expect(cfg.embedding.provider).toBe('onnx');
    expect(cfg.embedding.model).toBe('nomic-ai/modernbert-embed-base');
    expect(cfg.search.defaultMode).toBe('hybrid');
    expect(cfg.search.defaultLimit).toBe(10);
    expect(cfg.filters.fields).toEqual([]);
  });

  it('reads config file', () => {
    writeFileSync(configPath, JSON.stringify({
      vaultPath: '/test/vault',
      embedding: { provider: 'api', model: 'nomic-embed-text', baseUrl: 'http://localhost:11434/v1' },
      filters: { fields: ['sub', 'type'] },
    }));
    const cfg = loadConfig({ configDir: tmpDir });
    expect(cfg.vaultPath).toBe('/test/vault');
    expect(cfg.embedding.provider).toBe('api');
    expect(cfg.embedding.baseUrl).toBe('http://localhost:11434/v1');
    expect(cfg.filters.fields).toEqual(['sub', 'type']);
  });

  it('VS_ env vars override config file', () => {
    writeFileSync(configPath, JSON.stringify({ embedding: { provider: 'onnx' } }));
    process.env.VS_EMBEDDING_PROVIDER = 'api';
    process.env.VS_VAULT_PATH = '/env/vault';
    const cfg = loadConfig({ configDir: tmpDir });
    expect(cfg.embedding.provider).toBe('api');
    expect(cfg.vaultPath).toBe('/env/vault');
  });

  it('legacy OPENAI_* env vars work as fallback', () => {
    process.env.OPENAI_BASE_URL = 'http://legacy:4000/v1';
    process.env.OPENAI_EMBEDDING_MODEL = 'text-embedding-3-small';
    process.env.VAULT_PATH = '/legacy/vault';
    const cfg = loadConfig({ configDir: tmpDir });
    expect(cfg.embedding.baseUrl).toBe('http://legacy:4000/v1');
    expect(cfg.embedding.model).toBe('text-embedding-3-small');
    expect(cfg.vaultPath).toBe('/legacy/vault');
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_EMBEDDING_MODEL;
    delete process.env.VAULT_PATH;
  });

  it('CLI overrides take highest priority', () => {
    writeFileSync(configPath, JSON.stringify({ vaultPath: '/file' }));
    process.env.VS_VAULT_PATH = '/env';
    const cfg = loadConfig({ configDir: tmpDir, cliOverrides: { vaultPath: '/cli' } });
    expect(cfg.vaultPath).toBe('/cli');
    delete process.env.VS_VAULT_PATH;
  });

  it('computes default paths from configDir', () => {
    const cfg = loadConfig({ configDir: tmpDir });
    expect(cfg.dbPath).toBe(join(tmpDir, 'data', 'vault-search.db'));
    expect(cfg.modelsPath).toBe(join(tmpDir, 'models'));
  });
});
