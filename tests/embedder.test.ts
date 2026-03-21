import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RateLimiter } from '../src/core/rate-limiter.js';

// Mock config before importing embedder
vi.mock('../src/core/config.js', () => ({
  config: {
    apiKey: 'test-key',
    apiBaseUrl: 'https://api.test.com/v1',
    apiModel: 'test-model',
    batchSize: 10,
    chunkContextFallback: 512,
  },
}));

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
  let limiter: RateLimiter;

  beforeEach(() => {
    limiter = new RateLimiter({ rpm: 600 }); // fast for tests
    mockFetch.mockReset();
  });

  afterEach(() => {
    limiter.destroy();
  });

  it('calls rate limiter acquire() before API call', async () => {
    const acquireSpy = vi.spyOn(limiter, 'acquire');
    mockFetch.mockResolvedValueOnce(
      makeEmbeddingResponse([[0.1, 0.2, 0.3]]),
    );

    await embed(['hello'], { limiter });
    expect(acquireSpy).toHaveBeenCalledTimes(1);
  });

  it('calls limiter.recordSuccess() on success', async () => {
    const successSpy = vi.spyOn(limiter, 'recordSuccess');
    mockFetch.mockResolvedValueOnce(
      makeEmbeddingResponse([[0.1, 0.2, 0.3]]),
    );

    await embed(['hello'], { limiter });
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
    // Create a mock limiter that doesn't actually sleep
    const mockLimiter = {
      acquire: vi.fn().mockResolvedValue(undefined),
      recordError: vi.fn(),
      recordSuccess: vi.fn(),
      get backoffMs() { return 0; },
    } as unknown as RateLimiter;

    // First call: 429, then succeeds on retry
    mockFetch
      .mockResolvedValueOnce(make429Response())
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.1, 0.2]]));

    await embed(['hello'], { limiter: mockLimiter });

    expect(mockLimiter.recordError).toHaveBeenCalledWith(429);
  });

  it('permanent 4xx errors (not 429) mark chunk as failed (null)', async () => {
    mockFetch.mockResolvedValueOnce(make400Response());

    const results = await embed(['hello'], { limiter });
    expect(results).toHaveLength(1);
    expect(results[0]).toBeNull();
  });
});

describe('embedWithModel', () => {
  let limiter: RateLimiter;

  beforeEach(() => {
    limiter = new RateLimiter({ rpm: 600 });
    mockFetch.mockReset();
  });

  afterEach(() => {
    limiter.destroy();
  });

  it('returns model name alongside embeddings', async () => {
    mockFetch.mockResolvedValueOnce(
      makeEmbeddingResponse([[0.1, 0.2]], 'my-model'),
    );

    const results = await embedWithModel(['hello'], { limiter });
    expect(results).toHaveLength(1);
    expect(results[0]!.model).toBe('my-model');
    expect(results[0]!.embedding).toBeInstanceOf(Float32Array);
  });

  it('returns null model on permanent error', async () => {
    mockFetch.mockResolvedValueOnce(make400Response());

    const results = await embedWithModel(['hello'], { limiter });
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
  let limiter: RateLimiter;

  // Simple in-memory mock for the DB
  function createMockDb() {
    const chunks = [
      { id: 1, text: 'failed chunk 1' },
      { id: 2, text: 'failed chunk 2' },
      { id: 3, text: 'failed chunk 3' },
    ];

    const updates: Array<{ id: number; status: string; model: string }> = [];
    const vecInserts: Array<{ chunkId: bigint; table: string }> = [];
    let failedCount = chunks.length;

    const db = {
      prepare: vi.fn((sql: string) => {
        if (sql.includes('SELECT id, text FROM chunks WHERE embedding_status')) {
          return {
            all: (_status: string, limit: number) =>
              chunks.slice(0, limit),
          };
        }
        if (sql.includes('UPDATE chunks SET embedding_status')) {
          return {
            run: (status: string, model: string, id: number) => {
              updates.push({ id, status, model });
              if (status === 'ok') failedCount--;
            },
          };
        }
        if (sql.includes('INSERT OR REPLACE INTO') && sql.includes('chunk_id')) {
          return {
            run: (chunkId: bigint, _embedding: Float32Array) => {
              vecInserts.push({ chunkId, table: sql });
            },
          };
        }
        if (sql.includes('SELECT vec_table FROM embedding_models')) {
          return {
            get: (): { vec_table: string } => ({ vec_table: 'vec_test_model' }),
          };
        }
        if (sql.includes("SELECT COUNT(*) as n FROM chunks WHERE embedding_status = 'failed'")) {
          return {
            get: (): { n: number } => ({ n: failedCount }),
          };
        }
        // Fallback
        return { all: () => [] as unknown[], get: (): undefined => undefined, run: () => {} };
      }),
      exec: vi.fn(),
      _updates: updates,
      _vecInserts: vecInserts,
    };

    return db;
  }

  beforeEach(() => {
    limiter = new RateLimiter({ rpm: 600 });
    mockFetch.mockReset();
  });

  afterEach(() => {
    limiter.destroy();
  });

  it('processes failed chunks and updates status', async () => {
    const db = createMockDb();

    // All 3 chunks succeed
    mockFetch
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.1, 0.2]], 'test-model'))
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.3, 0.4]], 'test-model'))
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.5, 0.6]], 'test-model'));

    const result = await retryFailedChunks(db as any, { limiter, limit: 10 });

    expect(result.succeeded).toBe(3);
    expect(result.failed).toBe(0);
    expect(result.remaining).toBe(0);

    // Check that status was updated to 'ok' for each chunk
    expect(db._updates).toHaveLength(3);
    for (const u of db._updates) {
      expect(u.status).toBe('ok');
      expect(u.model).toBe('test-model');
    }
  });

  it('counts failures when API errors on some chunks', async () => {
    const db = createMockDb();

    // First succeeds, second fails (400), third succeeds
    mockFetch
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.1, 0.2]], 'test-model'))
      .mockResolvedValueOnce(make400Response())
      .mockResolvedValueOnce(makeEmbeddingResponse([[0.5, 0.6]], 'test-model'));

    const result = await retryFailedChunks(db as any, { limiter, limit: 10 });

    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(1);
  });
});
