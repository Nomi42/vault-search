import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { config, getConfig } from './core/config.js';
import { openDb, initVecTable, getStoredEmbeddingDim } from './core/db.js';
import { initRateLimiter } from './core/rate-limiter.js';
import { getContextLength, primeEmbeddingDim, probeEmbeddingApi, embedPendingChunks, retryFailedChunks } from './core/embedder.js';
import { startBackgroundIndexing, startWatcher } from './core/indexer.js';

export interface App {
  embeddingAvailable: boolean;
  retryTimer?: ReturnType<typeof setInterval>;
}

/** Stage 1: config + DB. Required by all commands except `config`. */
export function initCore(): void {
  const cfg = getConfig();
  mkdirSync(join(cfg.configDir, 'data'), { recursive: true });
  mkdirSync(cfg.modelsPath, { recursive: true });
  openDb();
}

/** Stage 2: rate limiter + embedding setup. Required by reindex/serve/mcp. */
export async function initEmbedding(): Promise<boolean> {
  initRateLimiter(getConfig().embedding.rpm);

  const storedDim = getStoredEmbeddingDim();
  if (storedDim !== null) {
    primeEmbeddingDim(storedDim);
    initVecTable(storedDim);
    return true;
  }

  try {
    const { dim } = await probeEmbeddingApi(config);
    primeEmbeddingDim(dim);
    initVecTable(dim);
    return true;
  } catch {
    console.warn('[lifecycle] Embedding API unreachable, starting in text-search-only mode');
    return false;
  }
}

/** Stage 3: background services. Required by serve/mcp.
 *  @param embeddingAvailable — pass result of initEmbedding(). If false, skip Phase 2.
 */
export async function startServices(embeddingAvailable = true): Promise<App> {
  const contextLength = await getContextLength();

  // Phase 1: incremental vault scan
  await startBackgroundIndexing(contextLength);

  // Phase 2: embed pending chunks in background (skip if no embedding API)
  if (embeddingAvailable) embedPendingChunks({
    onProgress: (done, total) => {
      process.stderr.write(`\r[embedding] ${done}/${total} (${Math.round(done/total*100)}%)`);
    },
  }).catch(err => {
    console.warn('[lifecycle] background embedding error:', err);
  });

  // File watcher
  startWatcher(contextLength);

  // Retry timer
  const retryTimer = setInterval(
    () => retryFailedChunks().catch(() => {}),
    config.embeddingRetryInterval * 60 * 1000,
  );
  retryTimer.unref();

  return { embeddingAvailable, retryTimer };
}

export async function stopServices(app: App): Promise<void> {
  if (app.retryTimer) {
    clearInterval(app.retryTimer);
    app.retryTimer = undefined;
  }
}
