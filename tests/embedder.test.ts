import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { initRateLimiter, getRateLimiter } from '../src/core/rate-limiter.js';

// Mock config before importing embedder
vi.mock('../src/core/config.js', () => {
  const mockConfig = {
    apiKey: 'test-key',
    apiBaseUrl: 'https://api.test.com/v1',
    apiModel: 'test-model',
    batchSize: 10,
    chunkContextFallback: 512,
  };
  const mockFullConfig = {
    embedding: {
      provider: 'api' as const,
      model: 'test-model',
      quantization: 'int8',
      baseUrl: 'https://api.test.com/v1',
      apiKey: 'test-key',
      rpm: 0,
    },
    modelsPath: '/tmp/vault-search-test/models',
    batchSize: 10,
    embeddingRetryInterval: 30,
  };
  return {
    config: mockConfig,
    getConfig: () => mockFullConfig,
  };
});

// Mock db module for retryFailedChunks/embedPendingChunks
vi.mock('../src/core/db.js', () => {
  let mockDb: any = null;
  let mockHasVec = false;
  return {
    getDb: () => {
      if (!mockDb) throw new Error('Database not initialized. Call openDb() first.');
      return mockDb;
    },
    hasVecTable: () => mockHasVec,
    __setMockDb: (db: any) => { mockDb = db; },
    __setHasVec: (val: boolean) => { mockHasVec = val; },
  };
});

// We need to mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// Also stub OPENAI_BASE_URL so useApiMode() returns true
process.env.OPENAI_BASE_URL = 'https://api.test.com/v1';

import {
  embed,
  embedWithModel,
  probeEmbeddingApi,
  retryFailedChunks,
  type EmbedResult,
} from '../src/core/embedder.js';

// Import the mock helpers
const dbMock = await import('../src/core/db.js') as any;

function makeEmbeddingResponse(
  embeddings: number[][],
  model = 'test-model',
): Response {
  return new Response(
    JSON.stringify({
      model,
      data: embeddings.map((emb, i) => ({ embedding: emb, index: i })),
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function make429Response(): Response {
  return new Response('Rate limited', { status: 429 });
}

function make400Response(): Response {
  return new Response('Bad request', { status: 400 });
}

function make500Response(): Response {
  return new Response('Server error', { status: 500 });
}

describe('embed', () => {
  beforeEach(() => {
    initRateLimiter(600); // fast for tests
    mockFetch.mockReset();
  });

  afterEach(() => {
    const limiter = getRateLimiter();
    if (limiter) limiter.destroy();
  });

  it('calls rate limiter acquire() before API call', async () => {
    const limiter = getRateLimiter()!;
    const acquireSpy = vi.spyOn(limiter, 'acquire');
    mockFetch.mockResolvedValueOnce(
      makeEmbeddingResponse([[0.1, 0.2, 0.3]]),
    );

    await embed(['hello']);
    expect(acquireSpy).toHaveBeenCalledTimes(1);
  });

  it('calls limiter.recordSuccess() on success', async () => {
    const limiter = getRateLimiter()!;
    const successSpy = vi.spyOn(limiter, 'recordSuccess');
    mockFetch.mockResolvedValueOnce(
      makeEmbeddingResponse([[0.1, 0.2, 0.3]]),
    );

    await embed(['hello']);
    expect(successSpy).toHaveBeenCalledTimes(1);
  });

  it('returns Float32Array embeddings', async () => {
    mockFetch.mockResolvedValueOnce(
      makeEmbeddingResponse([[0.1, 0.2, 0.3]]),
    );

    const results = await embed(['hello']);
    expect(results).toHaveLength(1);
    expect(results[0]).toBeInstanceOf(Float32Array);
    expect(results[0]!.length).toBe(3);
  });

  it('supports legacy (texts, type) call signature', async () => {
    mockFetch.mockResolvedValueOnce(
      makeEmbeddingResponse([[0.1, 0.2]]),
    );

    const results = await embed(['query text'], 'query');
    expect(results).toHaveLength(1);
    expect(results[0]).toBeInstanceOf(Float32Array);
  });

  it('429 triggers recordError() on the limiter', async () => {
    const limiter = getRateLimiter()!;
    const errorSpy = vi.spyOn(limiter, 'recordError').mockImplementation(() => {});
    // Mock backoffMs to 0 so the retry doesn't sleep
    vi.spyOn(limiter, 'backoffMs', 'get').mockReturnValue(0);
    // Mock acquire to not wait on backoff
    vi.spyOn(limiter, 'acquire').mockResolvedValue(undefined);

    // First call: 429, then succeeds on retry
    mockFetch
      .mockResolvedValueOnce(make429Response())
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.1, 0.2]]));

    await embed(['hello']);

    expect(errorSpy).toHaveBeenCalledWith(429);
  });

  it('permanent 4xx errors (not 429) mark chunk as failed after halving', async () => {
    // 400 on every attempt — eventually gives up after halving retries
    mockFetch.mockResolvedValue(make400Response());
    const results = await embed(['hello']);
    expect(results).toHaveLength(1);
    expect(results[0]).toBeNull();
  });
});

describe('adaptive truncation', () => {
  beforeEach(() => {
    initRateLimiter(600);
    mockFetch.mockReset();
  });

  afterEach(() => {
    const limiter = getRateLimiter();
    if (limiter) limiter.destroy();
  });

  it('passes text under generous limit unchanged', async () => {
    // chunkContextFallback=512, generous limit = 512 * 3.0 = 1536
    // Text of 1000 chars should pass through unchanged
    mockFetch.mockResolvedValueOnce(makeEmbeddingResponse([[0.1, 0.2]]));
    await embed(['a'.repeat(1000)]);
    const body = JSON.parse(mockFetch.mock.calls[0]![1].body as string) as { input: string[] };
    expect(body.input[0]!.length).toBe(1000);
  });

  it('truncates oversized text to conservative limit', async () => {
    // chunkContextFallback=512, generous limit = 1536, conservative = 512 * 1.8 = 921
    // Text of 2000 chars should be truncated to 921
    mockFetch.mockResolvedValueOnce(makeEmbeddingResponse([[0.1, 0.2]]));
    await embed(['a'.repeat(2000)]);
    const body = JSON.parse(mockFetch.mock.calls[0]![1].body as string) as { input: string[] };
    expect(body.input[0]!.length).toBe(921);
  });
});

describe('catch-400-and-halve', () => {
  beforeEach(() => {
    initRateLimiter(600);
    mockFetch.mockReset();
  });

  afterEach(() => {
    const limiter = getRateLimiter();
    if (limiter) limiter.destroy();
  });

  it('retries with halved text on 400 error', async () => {
    // First call: 400 (text too long), second call: success with halved text
    mockFetch
      .mockResolvedValueOnce(make400Response())
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.1, 0.2]]));
    const results = await embed(['x'.repeat(1000)]);
    expect(results[0]).toBeInstanceOf(Float32Array);
    // Verify second call used halved text
    const secondBody = JSON.parse(mockFetch.mock.calls[1]![1].body as string) as { input: string[] };
    expect(secondBody.input[0]!.length).toBe(500);
  });

  it('converges after multiple halving retries', async () => {
    mockFetch
      .mockResolvedValueOnce(make400Response())
      .mockResolvedValueOnce(make400Response())
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.1, 0.2]]));
    const results = await embed(['x'.repeat(1000)]);
    expect(results[0]).toBeInstanceOf(Float32Array);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('gives up after max halving attempts', async () => {
    // 400 on every attempt — should give up after 1 original + 4 halving = 5 calls
    mockFetch.mockResolvedValue(make400Response());
    const results = await embed(['x'.repeat(1000)]);
    expect(results[0]).toBeNull();
  });
});

describe('embedWithModel', () => {
  beforeEach(() => {
    initRateLimiter(600);
    mockFetch.mockReset();
  });

  afterEach(() => {
    const limiter = getRateLimiter();
    if (limiter) limiter.destroy();
  });

  it('returns model name alongside embeddings', async () => {
    mockFetch.mockResolvedValueOnce(
      makeEmbeddingResponse([[0.1, 0.2]], 'my-model'),
    );

    const results = await embedWithModel(['hello']);
    expect(results).toHaveLength(1);
    expect(results[0]!.model).toBe('my-model');
    expect(results[0]!.embedding).toBeInstanceOf(Float32Array);
  });

  it('returns null model on permanent error', async () => {
    // 400 on every attempt — halving retries also fail
    mockFetch.mockResolvedValue(make400Response());

    const results = await embedWithModel(['hello']);
    expect(results[0]!.embedding).toBeNull();
    expect(results[0]!.model).toBeNull();
  });
});

describe('probeEmbeddingApi', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('returns model name and dimension from API', async () => {
    mockFetch.mockResolvedValueOnce(
      makeEmbeddingResponse([[0.1, 0.2, 0.3, 0.4]], 'discovered-model'),
    );

    const result = await probeEmbeddingApi({
      apiBaseUrl: 'https://api.test.com/v1',
      apiKey: 'key',
      apiModel: 'test-model',
    });

    expect(result.name).toBe('discovered-model');
    expect(result.dim).toBe(4);
  });

  it('throws on API error', async () => {
    mockFetch.mockResolvedValueOnce(make500Response());

    await expect(
      probeEmbeddingApi({
        apiBaseUrl: 'https://api.test.com/v1',
        apiModel: 'test-model',
      }),
    ).rejects.toThrow('Embedding API probe error 500');
  });
});

describe('retryFailedChunks', () => {
  // In-memory mock for the DB with fail_count tracking
  function createMockDb() {
    const chunks = [
      { id: 1, text: 'failed chunk 1' },
      { id: 2, text: 'failed chunk 2' },
      { id: 3, text: 'failed chunk 3' },
    ];

    const updates: Array<{ id: number; status: string; failCount?: boolean }> = [];
    const resets: Array<{ type: 'selective' | 'all' }> = [];
    let pendingCount = chunks.length;

    const db = {
      prepare: vi.fn((sql: string) => {
        // Count pending chunks
        if (sql.includes('COUNT(*)') && sql.includes("embedding_status = 'pending'")) {
          return { get: (): { n: number } => ({ n: pendingCount }) };
        }
        // Select pending chunks
        if (sql.includes('SELECT id, text') && sql.includes("embedding_status = 'pending'")) {
          return {
            all: (limit: number) => chunks.slice(0, Math.min(limit, pendingCount)),
          };
        }
        // Update to ok
        if (sql.includes("embedding_status = 'ok'")) {
          return {
            run: (id: number) => {
              updates.push({ id, status: 'ok' });
              pendingCount--;
            },
          };
        }
        // Update to failed with fail_count increment
        if (sql.includes('fail_count = fail_count + 1')) {
          return {
            run: (id: number) => {
              updates.push({ id, status: 'failed', failCount: true });
              pendingCount--;
            },
          };
        }
        // Selective reset: failed with fail_count < 3 -> pending
        if (sql.includes("embedding_status = 'pending'") && sql.includes('fail_count < 3')) {
          return {
            run: () => {
              resets.push({ type: 'selective' });
              pendingCount = 2; // simulate 2 retryable chunks
              return { changes: 2 };
            },
          };
        }
        // Full reset: all failed -> pending, fail_count = 0
        if (sql.includes("embedding_status = 'pending', fail_count = 0")) {
          return {
            run: () => {
              resets.push({ type: 'all' });
              pendingCount = chunks.length;
              return { changes: chunks.length };
            },
          };
        }
        // vec_chunks insert
        if (sql.includes('INSERT OR REPLACE INTO vec_chunks')) {
          return { run: () => {} };
        }
        // Fallback
        return { all: () => [] as unknown[], get: (): undefined => undefined, run: () => ({ changes: 0 }) };
      }),
      exec: vi.fn(),
      _updates: updates,
      _resets: resets,
    };

    return db;
  }

  beforeEach(() => {
    initRateLimiter(600);
    mockFetch.mockReset();
  });

  afterEach(() => {
    const limiter = getRateLimiter();
    if (limiter) limiter.destroy();
    dbMock.__setMockDb(null);
    dbMock.__setHasVec(false);
  });

  it('processes pending chunks and updates status', async () => {
    const db = createMockDb();
    dbMock.__setMockDb(db);
    dbMock.__setHasVec(true);

    // All 3 chunks embed successfully
    mockFetch
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.1, 0.2], [0.3, 0.4], [0.5, 0.6]], 'test-model'));

    const result = await retryFailedChunks({ resetAll: true });

    expect(result.succeeded).toBe(3);
    expect(result.failed).toBe(0);

    const okUpdates = db._updates.filter((u: any) => u.status === 'ok');
    expect(okUpdates).toHaveLength(3);
  });

  it('increments fail_count on embedding failure', async () => {
    // Use a minimal mock with just 1 chunk to avoid batch-retry-individually cascading
    const updates: Array<{ id: number; status: string; failCount?: boolean }> = [];
    let pendingCount = 1;
    const singleChunkDb = {
      prepare: vi.fn((sql: string) => {
        if (sql.includes('COUNT(*)') && sql.includes("embedding_status = 'pending'")) {
          return { get: (): { n: number } => ({ n: pendingCount }) };
        }
        if (sql.includes('SELECT id, text') && sql.includes("embedding_status = 'pending'")) {
          return {
            all: () => pendingCount > 0 ? [{ id: 1, text: 'chunk' }] : [],
          };
        }
        if (sql.includes('fail_count = fail_count + 1')) {
          return {
            run: (id: number) => {
              updates.push({ id, status: 'failed', failCount: true });
              pendingCount--;
            },
          };
        }
        if (sql.includes("embedding_status = 'pending', fail_count = 0")) {
          return {
            run: () => { pendingCount = 1; return { changes: 1 }; },
          };
        }
        if (sql.includes('INSERT OR REPLACE INTO vec_chunks')) {
          return { run: () => {} };
        }
        return { all: () => [], get: (): undefined => undefined, run: () => ({ changes: 0 }) };
      }),
      exec: vi.fn(),
    };
    dbMock.__setMockDb(singleChunkDb);
    dbMock.__setHasVec(false);

    // 400 on every attempt — 1 original + 4 halving = 5 calls
    mockFetch.mockResolvedValue(make400Response());

    await retryFailedChunks({ resetAll: true });

    const failUpdates = updates.filter(u => u.failCount === true);
    expect(failUpdates).toHaveLength(1);
    expect(failUpdates[0]!.id).toBe(1);
  });

  it('selective retry resets only chunks with fail_count < 3', async () => {
    const db = createMockDb();
    dbMock.__setMockDb(db);
    dbMock.__setHasVec(true);

    // Succeed on all retries
    mockFetch.mockResolvedValue(makeEmbeddingResponse([[0.1, 0.2]], 'test-model'));

    await retryFailedChunks(); // no opts = timer-initiated selective reset

    expect(db._resets).toEqual([{ type: 'selective' }]);
  });

  it('resetAll resets all fail_counts', async () => {
    const db = createMockDb();
    dbMock.__setMockDb(db);
    dbMock.__setHasVec(true);

    mockFetch.mockResolvedValue(makeEmbeddingResponse([[0.1, 0.2]], 'test-model'));

    await retryFailedChunks({ resetAll: true, limit: 999999 });

    expect(db._resets).toEqual([{ type: 'all' }]);
  });
});
