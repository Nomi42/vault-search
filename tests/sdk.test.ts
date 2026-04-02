// tests/sdk.test.ts
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createVaultSearch, type VaultSearch } from '../src/sdk.js';
import { mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import os from 'os';

/**
 * SDK integration tests.
 *
 * Creates a temporary vault with a few markdown files and exercises
 * createVaultSearch, search, read, status, reindex, and close.
 */
describe('SDK — createVaultSearch', () => {
  const tmpDir = join(os.tmpdir(), `vs-sdk-test-${Date.now()}`);
  const vaultPath = join(tmpDir, 'vault');
  const dbPath = join(tmpDir, 'data', 'test.db');
  let vs: VaultSearch;

  beforeAll(async () => {
    // Create a minimal vault with two notes
    mkdirSync(join(vaultPath, 'notes'), { recursive: true });
    mkdirSync(join(tmpDir, 'data'), { recursive: true });

    writeFileSync(
      join(vaultPath, 'notes', 'hello.md'),
      [
        '---',
        'title: Hello World',
        'tags: [greeting, test]',
        '---',
        '',
        '# Hello World',
        '',
        'This is a test note about greetings and salutations.',
      ].join('\n'),
    );

    writeFileSync(
      join(vaultPath, 'notes', 'rust.md'),
      [
        '---',
        'title: Rust Programming',
        'tags: [programming, rust]',
        '---',
        '',
        '# Rust Programming',
        '',
        'Rust is a systems programming language focused on safety and performance.',
        'It provides memory safety without garbage collection.',
      ].join('\n'),
    );

    writeFileSync(
      join(vaultPath, 'notes', 'links.md'),
      [
        '---',
        'title: Links Test',
        'tags: [meta]',
        '---',
        '',
        '# Links',
        '',
        'See [[hello]] and [[rust]].',
      ].join('\n'),
    );

    // Clear VS_ env vars to avoid pollution from host environment
    const savedEnv: Record<string, string | undefined> = {};
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('VS_') || key === 'VAULT_PATH' || key === 'OPENAI_API_KEY') {
        savedEnv[key] = process.env[key];
        delete process.env[key];
      }
    }

    vs = await createVaultSearch({
      vaultPath,
      dbPath,
      embeddingProvider: 'onnx',
    });

    // Restore env vars
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val !== undefined) process.env[key] = val;
      else delete process.env[key];
    }
  }, 120_000); // ONNX model loading can take a while

  afterAll(async () => {
    if (vs) await vs.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('status() returns vault info', async () => {
    const status = await vs.status();
    expect(status.vault).toBe(vaultPath);
    expect(status.total).toBeGreaterThanOrEqual(3);
    expect(typeof status.chunks).toBe('number');
    expect(typeof status.contextLength).toBe('number');
  });

  it('search() with text query returns results', async () => {
    const results = await vs.search({ query: 'hello world greeting' });
    expect(Array.isArray(results)).toBe(true);
    // At least the hello.md note should match via fulltext/title
    const paths = results.map((r) => r.path);
    expect(paths.some((p) => p.includes('hello'))).toBe(true);
  });

  it('search() with mode=title finds notes by title', async () => {
    const results = await vs.search({ query: 'Rust Programming', mode: 'title' });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.path).toContain('rust');
  });

  it('search() with limit option caps results', async () => {
    const results = await vs.search({ query: 'test', limit: 1 });
    expect(results.length).toBeLessThanOrEqual(1);
  });

  it('read() returns note content', async () => {
    const results = await vs.read('notes/hello.md');
    expect(results.length).toBe(1);
    const note = results[0]!;
    expect(note.found).toBe(true);
    if (note.found) {
      expect(note.title).toBe('Hello World');
      expect(note.content).toContain('greetings');
    }
  });

  it('read() returns suggestions for missing path', async () => {
    const results = await vs.read('notes/nonexistent.md');
    expect(results.length).toBe(1);
    expect(results[0]!.found).toBe(false);
  });

  it('read() accepts array of paths', async () => {
    const results = await vs.read(['notes/hello.md', 'notes/rust.md']);
    expect(results.length).toBe(2);
    expect(results.every((r) => r.found)).toBe(true);
  });

  it('reindex() runs without error', async () => {
    const result = await vs.reindex();
    expect(typeof result.indexed).toBe('number');
    expect(typeof result.skipped).toBe('number');
    expect(typeof result.errors).toBe('number');
  });

  it('reindex() single file works', async () => {
    const result = await vs.reindex({ path: 'notes/hello.md' });
    expect(result.indexed + result.skipped).toBe(1);
  });

  it('throws after close()', async () => {
    // Create a second instance just to test close behavior
    const savedEnv: Record<string, string | undefined> = {};
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('VS_') || key === 'VAULT_PATH' || key === 'OPENAI_API_KEY') {
        savedEnv[key] = process.env[key];
        delete process.env[key];
      }
    }

    const vs2 = await createVaultSearch({
      vaultPath,
      dbPath: join(tmpDir, 'data', 'test2.db'),
      embeddingProvider: 'onnx',
    });

    for (const [key, val] of Object.entries(savedEnv)) {
      if (val !== undefined) process.env[key] = val;
      else delete process.env[key];
    }

    await vs2.close();
    await expect(vs2.search({ query: 'test' })).rejects.toThrow('closed');
    await expect(vs2.status()).rejects.toThrow('closed');
  }, 120_000);
});
