import { config, getConfig } from './config.js';
import { getRateLimiter } from './rate-limiter.js';
import { getDb, hasVecTable } from './db.js';

/** @deprecated Use `getLocalModel()` instead. */
export const LOCAL_MODEL = 'Xenova/multilingual-e5-small';

export function getLocalModel(): string {
  return getConfig().embedding.model;
}

let localPipeline: any = null;
let cachedContextLength: number | null = null;
let cachedDim: number | null = null;

// Known context lengths for embedding models across all providers.
// Sources: OpenRouter /api/v1/embeddings/models, Ollama library,
//          Voyage AI docs, Cohere docs, OpenAI docs.
const KNOWN_CONTEXT_LENGTHS: Record<string, number> = {
  // ── OpenAI (direct API and OpenRouter) ───────────────────
  'openai/text-embedding-3-small': 8192,
  'openai/text-embedding-3-large': 8192,
  'openai/text-embedding-ada-002': 8192,
  'text-embedding-3-small': 8192,
  'text-embedding-3-large': 8192,
  'text-embedding-ada-002': 8192,

  // ── Mistral ───────────────────────────────────────────────
  'mistralai/mistral-embed': 8192,
  'mistralai/mistral-embed-2312': 8192,
  'mistralai/codestral-embed-2505': 8192,
  'mistral-embed': 8192,

  // ── Google ────────────────────────────────────────────────
  'google/gemini-embedding-001': 20000,
  'gemini-embedding-001': 20000,
  'text-embedding-004': 2048,
  'text-multilingual-embedding-002': 2048,

  // ── Qwen ─────────────────────────────────────────────────
  'qwen/qwen3-embedding-8b': 32000,
  'qwen/qwen3-embedding-4b': 32768,
  'qwen3-embedding-8b': 32000,
  'qwen3-embedding-4b': 32768,

  // ── Cohere ────────────────────────────────────────────────
  'cohere/embed-english-v3.0': 512,
  'cohere/embed-multilingual-v3.0': 512,
  'cohere/embed-english-light-v3.0': 512,
  'cohere/embed-multilingual-light-v3.0': 512,
  'embed-english-v3.0': 512,
  'embed-multilingual-v3.0': 512,
  'embed-english-light-v3.0': 512,
  'embed-multilingual-light-v3.0': 512,

  // ── Voyage AI ─────────────────────────────────────────────
  'voyage-4-large': 32000,
  'voyage-4': 32000,
  'voyage-4-lite': 32000,
  'voyage-4-nano': 32000,
  'voyage-3-large': 32000,
  'voyage-3.5': 32000,
  'voyage-3.5-lite': 32000,
  'voyage-3': 32000,
  'voyage-3-lite': 32000,
  'voyage-code-3': 32000,
  'voyage-finance-2': 32000,
  'voyage-multilingual-2': 32000,
  'voyage-large-2-instruct': 16000,
  'voyage-large-2': 16000,
  'voyage-law-2': 16000,
  'voyage-code-2': 16000,
  'voyage-2': 4000,

  // ── BAAI BGE (OpenRouter + Ollama short names) ────────────
  'baai/bge-m3': 8192,
  'baai/bge-base-en-v1.5': 512,
  'baai/bge-large-en-v1.5': 512,
  'bge-m3': 8192,
  'bge-large': 512,
  'bge-base': 512,

  // ── Sentence Transformers ─────────────────────────────────
  'sentence-transformers/all-minilm-l6-v2': 512,
  'sentence-transformers/all-minilm-l12-v2': 512,
  'sentence-transformers/all-mpnet-base-v2': 512,
  'sentence-transformers/multi-qa-mpnet-base-dot-v1': 512,
  'sentence-transformers/paraphrase-minilm-l6-v2': 512,

  // ── intfloat E5 ───────────────────────────────────────────
  'intfloat/e5-large-v2': 512,
  'intfloat/e5-base-v2': 512,
  'intfloat/multilingual-e5-large': 512,

  // ── thenlper GTE ──────────────────────────────────────────
  'thenlper/gte-base': 512,
  'thenlper/gte-large': 512,

  // ── NVIDIA ────────────────────────────────────────────────
  'nvidia/llama-nemotron-embed-vl-1b-v2': 131072,

  // ── Ollama local models (short names) ────────────────────
  'nomic-embed-text': 8192,
  'nomic-embed-text-v1.5': 8192,
  'mxbai-embed-large': 512,
  'all-minilm': 512,
  'snowflake-arctic-embed': 512,
  'paraphrase-multilingual': 512,

  // ── ModernBERT ──────────────────────────────────────────────
  'nomic-ai/modernbert-embed-base': 8192,
  'nomic-ai/nomic-embed-text-v1.5': 8192,
  'Alibaba-NLP/gte-modernbert-base': 8192,
  'ibm-granite/granite-embedding-125m-english': 8192,
  'ibm-granite/granite-embedding-30m-english': 8192,

  // ── Xenova-prefix models (compatible with @huggingface/transformers v3) ──
  'Xenova/multilingual-e5-small': 512,
  'Xenova/multilingual-e5-base': 512,
  'Xenova/nomic-embed-text-v1.5': 8192,
  'Xenova/all-MiniLM-L6-v2': 256,
  'Xenova/all-MiniLM-L12-v2': 256,
  'Xenova/bge-small-en-v1.5': 512,
};

export { KNOWN_CONTEXT_LENGTHS };

// ── Helper functions ──────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Ollama queues requests internally — parallel batches don't help and can crash
// buggy versions (v0.12.5+ bug: requests >2KB crash the server).
export function isOllamaEndpoint(): boolean {
  const url = config.apiBaseUrl.toLowerCase();
  return url.includes('11434') || url.includes('ollama');
}

// Use API mode when an API key is set OR when a custom base URL is configured
// (e.g. Ollama, LM Studio, local OpenAI-compatible servers — no key required)
export function useApiMode(): boolean {
  const cfg = getConfig();
  if (cfg.embedding.provider === 'api') return true;
  if (cfg.embedding.provider === 'onnx') return false;
  // Legacy auto-detect: API mode if key or base URL set
  return !!(cfg.embedding.apiKey || cfg.embedding.baseUrl);
}

function parseHttpStatus(err: unknown): number {
  if (!(err instanceof Error)) return 0;
  const match = /Embedding API error (\d{3})/.exec(err.message);
  return match ? parseInt(match[1]!, 10) : 0;
}

async function getLocalPipeline() {
  if (!localPipeline) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- optional dependency, may not be installed
    let hf: any;
    try {
      hf = await import('@huggingface/transformers');
    } catch {
      throw new Error(
        '[embedder] @huggingface/transformers is not installed (optional dependency missing).\n' +
          'To use the built-in local model, reinstall without --no-optional:\n' +
          '  npm install -g vault-search\n' +
          'To use an external embedding provider instead (Ollama, OpenAI, OpenRouter), set:\n' +
          '  VS_EMBEDDING_PROVIDER=api\n' +
          '  VS_EMBEDDING_BASE_URL=http://localhost:11434/v1  # Ollama example\n' +
          '  VS_EMBEDDING_MODEL=bge-m3',
      );
    }
    const model = getLocalModel();
    const cfg = getConfig();
    console.error(`[embedder] Loading ${model} (ONNX ${cfg.embedding.quantization})...`);
    // Redirect cache to ~/.vault-search/models/ so models survive npm install / node_modules wipes.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    hf.env.cacheDir = cfg.modelsPath;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment
    localPipeline = await hf.pipeline('feature-extraction', model, {
      device: 'cpu',
      dtype: cfg.embedding.quantization,
    });
  }
  // eslint-disable-next-line @typescript-eslint/no-unsafe-return
  return localPipeline;
}

// ── Context length ────────────────────────────────────────────

export async function getContextLength(): Promise<number> {
  if (cachedContextLength !== null) return cachedContextLength;

  if (useApiMode()) {
    if (KNOWN_CONTEXT_LENGTHS[config.apiModel]) {
      cachedContextLength = KNOWN_CONTEXT_LENGTHS[config.apiModel]!;
      return cachedContextLength;
    }

    try {
      const headers: Record<string, string> = {};
      if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;
      const res = await fetch(`${config.apiBaseUrl}/models/${config.apiModel}`, { headers });
      const data = (await res.json()) as { context_length?: number };
      cachedContextLength = data.context_length ?? config.chunkContextFallback;
      return cachedContextLength;
    } catch {
      // fall through to default
    }
  } else {
    const localModel = getLocalModel();
    if (KNOWN_CONTEXT_LENGTHS[localModel]) {
      cachedContextLength = KNOWN_CONTEXT_LENGTHS[localModel]!;
      return cachedContextLength;
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const pipeline = await getLocalPipeline();
      /* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
      const tokenizerMax: number | undefined = pipeline.tokenizer?.model_max_length;
      const modelMax: number | undefined = pipeline.model?.config?.max_position_embeddings;
      const maxLen: number | undefined = tokenizerMax ?? modelMax;
      /* eslint-enable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
      if (typeof maxLen === 'number' && maxLen > 0) {
        cachedContextLength = maxLen;
        return cachedContextLength;
      }
    } catch {
      // fall through
    }
  }

  cachedContextLength = config.chunkContextFallback;
  return cachedContextLength;
}

// ── Dimension probing / caching ───────────────────────────────

/**
 * Pre-seed the in-memory embedding dimension cache from a value read out of the
 * DB settings table. Call this instead of probeEmbeddingApi() when the dimension
 * is already stored so we avoid an unnecessary API round-trip on startup.
 */
export function primeEmbeddingDim(dim: number): void {
  if (cachedDim === null) cachedDim = dim;
}

/**
 * Get the embedding dimension by probing the API with a test input.
 * Caches the result in memory.
 */
export async function getEmbeddingDim(): Promise<number> {
  if (cachedDim !== null) return cachedDim;
  const [emb] = await embed(['dimension probe']);
  if (!emb) throw new Error('[embedder] dimension probe failed — embedding returned null');
  cachedDim = emb.length;
  return cachedDim;
}

/**
 * Probe the embedding API with a tiny test input to discover the model name
 * and embedding dimension. Returns { name, dim }. The result is cached in the
 * `embedding_models` table for offline startups.
 */
export async function probeEmbeddingApi(
  cfg: { apiBaseUrl: string; apiKey?: string; apiModel: string },
): Promise<{ name: string; dim: number }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers['Authorization'] = `Bearer ${cfg.apiKey}`;

  const res = await fetch(`${cfg.apiBaseUrl}/embeddings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: cfg.apiModel, input: ['dimension probe'] }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Embedding API probe error ${res.status}: ${text}`);
  }

  const data = (await res.json()) as {
    model?: string;
    data?: { embedding: number[] }[];
  };

  if (!data.data?.[0]) {
    throw new Error('[embedder] probe failed — no embedding data in response');
  }

  const name = data.model ?? cfg.apiModel;
  const dim = data.data[0].embedding.length;

  // Cache dimension in memory
  cachedDim = dim;

  return { name, dim };
}

// ── Embed function (rate-limited) ─────────────────────────────

export interface EmbedResult {
  embedding: Float32Array | null;
  model: string | null;
}

export interface EmbedOptions {
  type?: 'query' | 'document';
}

/**
 * Embed an array of texts, returning just the embeddings (backward-compatible).
 *
 * Overloads:
 *   embed(texts)                     — document mode
 *   embed(texts, 'query'|'document') — explicit type (legacy)
 *   embed(texts, { type })           — full options
 */
export async function embed(
  texts: string[],
  optsOrType?: EmbedOptions | 'query' | 'document',
): Promise<(Float32Array | null)[]> {
  const results = await embedWithModel(texts, optsOrType);
  return results.map((r) => r.embedding);
}

/**
 * Embed an array of texts, returning embeddings + model info per item.
 * Uses the global rate limiter to acquire tokens before each API call and
 * reports success/failure for adaptive backoff.
 */
/**
 * Truncate text to fit within the model's context window.
 * Uses worst-case estimate: ~2.9 chars per token (handles markdown-heavy,
 * URL-rich, and code-heavy notes where chars-per-token is lower than average).
 * This prevents 400 errors from API providers that reject oversized inputs.
 */
function truncateToContext(text: string, contextLength: number): string {
  // First pass: generous limit for normal prose (~3.0 chars/token)
  const generousLimit = Math.floor(contextLength * 3.0);
  if (text.length <= generousLimit) return text;
  // Oversized: use conservative limit (~1.8 chars/token) for URL/code-heavy content
  const safeLimit = Math.floor(contextLength * 1.8);
  return text.slice(0, safeLimit);
}

export async function embedWithModel(
  texts: string[],
  optsOrType?: EmbedOptions | 'query' | 'document',
): Promise<EmbedResult[]> {
  const opts: EmbedOptions =
    typeof optsOrType === 'string' ? { type: optsOrType } : (optsOrType ?? {});
  const type = opts.type ?? 'document';

  // Truncate texts to fit model context window (prevents 400 errors on oversized chunks)
  const ctxLen = cachedContextLength ?? config.chunkContextFallback;
  const safTexts = texts.map(t => truncateToContext(t, ctxLen));

  if (useApiMode()) {
    return embedViaApi(safTexts, type);
  }
  return embedLocal(safTexts, type);
}

// ── API embedding pipeline ────────────────────────────────────

const TRANSIENT_RETRY_DELAYS = [5_000, 10_000, 20_000]; // 3 retries: 5s, 10s, 20s

async function embedViaApi(
  texts: string[],
  type: 'query' | 'document',
): Promise<EmbedResult[]> {
  const results: EmbedResult[] = [];
  const batchSize = isOllamaEndpoint() ? 1 : config.batchSize;

  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const batchResults = await embedApiBatchWithFallback(batch, type);
    results.push(...batchResults);
  }

  return results;
}

async function embedApiBatch(
  texts: string[],
  type: 'query' | 'document' = 'document',
): Promise<{ embeddings: Float32Array[]; model: string }> {
  // Acquire rate limiter token before making the API call
  const limiter = getRateLimiter();
  if (limiter) {
    await limiter.acquire(type === 'query' ? { priority: true } : undefined);
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;

  const res = await fetch(`${config.apiBaseUrl}/embeddings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: config.apiModel, input: texts }),
  });

  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`Embedding API error ${res.status}: ${text}`);

    if (res.status === 429 && limiter) {
      limiter.recordError(429);
    }

    throw err;
  }

  // Success — record it
  if (limiter) {
    limiter.recordSuccess();
  }

  const data = (await res.json()) as {
    model?: string;
    data?: { embedding: number[]; index: number }[];
    error?: { message: string };
  };
  if (data.error || !data.data) {
    throw new Error(`Embedding API error: ${data.error?.message ?? 'unexpected response format'}`);
  }

  const model = data.model ?? config.apiModel;
  const embeddings = [...data.data]
    .sort((a, b) => a.index - b.index)
    .map((item) => new Float32Array(item.embedding));

  return { embeddings, model };
}

async function embedApiBatchWithFallback(
  texts: string[],
  type: 'query' | 'document' = 'document',
): Promise<EmbedResult[]> {
  try {
    const { embeddings, model } = await embedApiBatch(texts, type);
    return embeddings.map((emb) => ({ embedding: emb, model }));
  } catch (batchErr) {
    if (texts.length === 1) {
      const status = parseHttpStatus(batchErr);
      const limiter = getRateLimiter();

      // 4xx (not 429): try halving the text before giving up
      if (status >= 400 && status < 500 && status !== 429) {
        const MAX_HALVE_ATTEMPTS = 4;
        let halvedText = texts[0]!;
        for (let attempt = 0; attempt < MAX_HALVE_ATTEMPTS; attempt++) {
          halvedText = halvedText.slice(0, Math.floor(halvedText.length / 2));
          if (halvedText.length === 0) break;
          try {
            const { embeddings, model } = await embedApiBatch([halvedText], type);
            console.warn(
              `[embedder] chunk succeeded after truncating to ${halvedText.length} chars (attempt ${attempt + 1})`,
            );
            return embeddings.map((emb) => ({ embedding: emb, model }));
          } catch (retryErr) {
            const retryStatus = parseHttpStatus(retryErr);
            if (retryStatus >= 400 && retryStatus < 500 && retryStatus !== 429) {
              continue; // keep halving
            }
            break; // different error type, stop
          }
        }
        console.warn('[embedder] permanent error after halving attempts, marking chunk as failed');
        return [{ embedding: null, model: null }];
      }

      // 429: wait for adaptive backoff, then retry
      if (status === 429 && limiter) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const backoff = limiter.backoffMs;
          if (backoff > 0) {
            console.warn(
              `[embedder] rate limited (429), waiting ${backoff}ms (attempt ${attempt + 1}/3)`,
            );
            await sleep(backoff);
          }
          try {
            const { embeddings, model } = await embedApiBatch(texts, type);
            return embeddings.map((emb) => ({ embedding: emb, model }));
          } catch {
            // continue retry loop
          }
        }
        console.warn('[embedder] chunk failed after 429 retries, skipping');
        return [{ embedding: null, model: null }];
      }

      // Transient errors (5xx, network): 3 retries with 5s/10s/20s backoff
      const isTransient = status === 0 || status >= 500;
      if (isTransient) {
        for (let attempt = 0; attempt < TRANSIENT_RETRY_DELAYS.length; attempt++) {
          const delay = TRANSIENT_RETRY_DELAYS[attempt]!;
          console.warn(
            `[embedder] transient error (HTTP ${status}), retrying in ${delay}ms (attempt ${attempt + 1}/3)`,
          );
          await sleep(delay);
          try {
            const { embeddings, model } = await embedApiBatch(texts, type);
            return embeddings.map((emb) => ({ embedding: emb, model }));
          } catch {
            // try next attempt
          }
        }
      }

      console.warn(
        '[embedder] chunk unembeddable, skipping (note still indexed for text search)',
      );
      return [{ embedding: null, model: null }];
    }

    // Batch failed — retry each item individually
    console.warn('[embedder] batch failed, retrying one by one:', (batchErr as Error).message);
    const results: EmbedResult[] = [];
    for (const text of texts) {
      const [result] = await embedApiBatchWithFallback([text], type);
      results.push(result!);
    }
    return results;
  }
}

// ── Local model embedding ─────────────────────────────────────

async function embedLocal(
  texts: string[],
  type: 'query' | 'document',
): Promise<EmbedResult[]> {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
  const pipeline = await getLocalPipeline();
  const results: EmbedResult[] = [];
  const prefix = type === 'query' ? 'query: ' : 'passage: ';

  for (let i = 0; i < texts.length; i += config.batchSize) {
    const batch = texts.slice(i, i + config.batchSize);
    const batchResults = await Promise.all(
      batch.map(async (text) => {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call
        const output = await pipeline(prefix + text, { pooling: 'mean', normalize: true });
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        return { embedding: new Float32Array(output.data) as Float32Array, model: getLocalModel() };
      }),
    );
    results.push(...batchResults);
  }

  return results;
}

// ── Phase 2 embedding engine ──────────────────────────────────

export async function embedPendingChunks(opts?: {
  batchSize?: number;
  onProgress?: (embedded: number, total: number) => void;
}): Promise<{ embedded: number; failed: number; remaining: number }> {
  const db = getDb();
  const batchSize = opts?.batchSize ?? config.batchSize;

  const totalPending = (db.prepare(
    "SELECT COUNT(*) as n FROM chunks WHERE embedding_status = 'pending'"
  ).get() as { n: number }).n;

  if (totalPending === 0) return { embedded: 0, failed: 0, remaining: 0 };

  let embedded = 0;
  let failed = 0;

  while (true) {
    const chunks = db.prepare(
      "SELECT id, text FROM chunks WHERE embedding_status = 'pending' LIMIT ?"
    ).all(batchSize) as { id: number; text: string }[];

    if (chunks.length === 0) break;

    const texts = chunks.map(c => c.text);
    const embeddings = await embed(texts, 'document');

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const emb = embeddings[i];
      if (emb) {
        db.prepare("UPDATE chunks SET embedding_status = 'ok' WHERE id = ?").run(chunk.id);
        if (hasVecTable()) {
          db.prepare('INSERT OR REPLACE INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)').run(BigInt(chunk.id), emb);
        }
        embedded++;
      } else {
        db.prepare("UPDATE chunks SET embedding_status = 'failed', fail_count = fail_count + 1 WHERE id = ?").run(chunk.id);
        failed++;
      }
    }

    opts?.onProgress?.(embedded, totalPending);
  }

  const remaining = (db.prepare(
    "SELECT COUNT(*) as n FROM chunks WHERE embedding_status = 'pending'"
  ).get() as { n: number }).n;

  return { embedded, failed, remaining };
}

// ── Retry sweep ───────────────────────────────────────────────

export async function retryFailedChunks(opts?: { limit?: number; resetAll?: boolean }) {
  const db = getDb();
  const limit = opts?.limit ?? 50;

  if (opts?.resetAll) {
    // User-initiated: reset ALL failed chunks
    db.prepare("UPDATE chunks SET embedding_status = 'pending', fail_count = 0 WHERE embedding_status = 'failed'").run();
  } else {
    // Timer-initiated: only reset chunks that haven't permanently failed (< 3 attempts)
    const reset = db.prepare(
      "UPDATE chunks SET embedding_status = 'pending' WHERE embedding_status = 'failed' AND fail_count < 3"
    ).run();
    if (reset.changes === 0) return { succeeded: 0, failed: 0, remaining: 0 };
  }

  const r = await embedPendingChunks({ batchSize: limit });
  return { succeeded: r.embedded, failed: r.failed, remaining: r.remaining };
}
