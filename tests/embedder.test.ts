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
    mockFetch.mockResolvedValueOnce(make400Response());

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
  // Simple in-memory mock for the DB
  function createMockDb() {
    const chunks = [
      { id: 1, text: 'failed chunk 1' },
      { id: 2, text: 'failed chunk 2' },
      { id: 3, text: 'failed chunk 3' },
    ];

    const updates: Array<{ id: number; status: string }> = [];
    let pendingCount = chunks.length;

    const db = {
      prepare: vi.fn((sql: string) => {
        if (sql.includes("SELECT COUNT(*) as n FROM chunks WHERE embedding_status IN ('pending', 'failed')")) {
          return {
            get: (): { n: number } => ({ n: pendingCount }),
          };
        }
        if (sql.includes('SELECT id, text FROM chunks WHERE embedding_status')) {
          return {
            all: (limit: number) => {
              const result = chunks.slice(0, Math.min(limit, pendingCount));
              return result;
            },
          };
        }
        if (sql.includes("UPDATE chunks SET embedding_status = 'ok'")) {
          return {
            run: (id: number) => {
              updates.push({ id, status: 'ok' });
              pendingCount--;
            },
          };
        }
        if (sql.includes("UPDATE chunks SET embedding_status = 'failed'")) {
          return {
            run: (id: number) => {
              updates.push({ id, status: 'failed' });
              // Remove from pending so the loop terminates
              pendingCount--;
            },
          };
        }
        if (sql.includes('INSERT OR REPLACE INTO vec_chunks')) {
          return {
            run: () => {},
          };
        }
        // Fallback
        return { all: () => [] as unknown[], get: (): undefined => undefined, run: () => {} };
      }),
      exec: vi.fn(),
      _updates: updates,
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

  it('processes failed chunks and updates status', async () => {
    const db = createMockDb();
    dbMock.__setMockDb(db);
    dbMock.__setHasVec(true);

    // All 3 chunks embed as a single batch
    mockFetch
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.1, 0.2], [0.3, 0.4], [0.5, 0.6]], 'test-model'));

    const result = await retryFailedChunks(10);

    expect(result.succeeded).toBe(3);
    expect(result.failed).toBe(0);
    expect(result.remaining).toBe(0);

    // Check that status was updated to 'ok' for each chunk
    const okUpdates = db._updates.filter((u: any) => u.status === 'ok');
    expect(okUpdates).toHaveLength(3);
  });

  it('counts failures when API errors on some chunks', async () => {
    const db = createMockDb();
    dbMock.__setMockDb(db);
    dbMock.__setHasVec(true);

    // Batch of 3 fails, then individual retries: 1 succeeds, 2 fails (400), 3 succeeds
    mockFetch
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.1, 0.2], [0.3, 0.4], [0.5, 0.6]], 'test-model'))
      // Second batch (remaining 0) won't be called
      ;

    // Actually, with batchSize=10 all 3 come in one batch and all succeed or all fail.
    // Let's test with individual failures by making batch fail then individual:
    mockFetch.mockReset();
    // batch of 3 returns only 2 good + 1 null via the embed pipeline
    // Actually the API returns all or none. Let's use a simpler approach:
    // batch fails, then individual: succeed, 400, succeed
    mockFetch
      .mockRejectedValueOnce(new Error('batch error'))  // batch of 3 fails
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.1, 0.2]], 'test-model'))  // chunk 1
      .mockResolvedValueOnce(make400Response())  // chunk 2 - permanent error
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.5, 0.6]], 'test-model')); // chunk 3

    const result = await retryFailedChunks(10);

    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(1);
  });
});
