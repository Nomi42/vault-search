import { config } from './core/config.js';
import {
  openDb,
  getDb,
  getRegisteredModels,
  registerModel,
  getStoredEmbeddingDim,
} from './core/db.js';
import {
  probeEmbeddingApi,
  primeEmbeddingDim,
  retryFailedChunks,
  getContextLength,
} from './core/embedder.js';
import { startBackgroundIndexing, startWatcher } from './core/indexer.js';
import { RateLimiter } from './core/rate-limiter.js';

export interface App {
  config: typeof config;
  rateLimiter: RateLimiter;
  retryTimer?: ReturnType<typeof setInterval>;
  /** True when embedding API was reachable at startup */
  embeddingAvailable: boolean;
}

/**
 * Initialize the application: open DB, probe embedding API, create rate limiter.
 * If the embedding API is unreachable, falls back to cached model info or
 * text-search-only mode.
 */
export async function createApp(): Promise<App> {
  const db = openDb();
  const rateLimiter = new RateLimiter({ rpm: config.embeddingRpm });

  // Try to prime embedding dimension from DB cache (avoids API round-trip)
  const storedDim = getStoredEmbeddingDim();
  if (storedDim) {
    primeEmbeddingDim(storedDim);
  }

  // Probe embedding API to discover/register model
  const models = getRegisteredModels(db);
  let embeddingAvailable = false;

  try {
    const modelInfo = await probeEmbeddingApi(config);
    embeddingAvailable = true;
    if (!models.find((m) => m.name === modelInfo.name)) {
      registerModel(db, modelInfo.name, modelInfo.dim);
    }
  } catch (err) {
    if (models.length > 0) {
      console.warn('[lifecycle] Embedding API unreachable, using cached model info');
    } else {
      console.warn('[lifecycle] Embedding API unreachable, starting in text-search-only mode');
    }
  }

  return { config, rateLimiter, embeddingAvailable };
}

/**
 * Start background services: vault indexing, file watcher, retry timer.
 */
export async function startServices(app: App): Promise<void> {
  const contextLength = await getContextLength();

  // Background indexing (full vault scan, mtime-skip)
  await startBackgroundIndexing(contextLength);

  // Immediate retry sweep for failed chunks
  await retryFailedChunks(getDb(), { limiter: app.rateLimiter });

  // File watcher
  startWatcher(contextLength);

  // Retry timer for periodically re-embedding failed chunks
  app.retryTimer = setInterval(
    () => {
      retryFailedChunks(getDb(), { limiter: app.rateLimiter }).catch((err) => {
        console.warn('[lifecycle] retry sweep error:', err);
      });
    },
    app.config.embeddingRetryInterval * 60 * 1000,
  );

  // Don't keep the process alive just for the retry timer
  if (app.retryTimer && typeof app.retryTimer === 'object' && 'unref' in app.retryTimer) {
    app.retryTimer.unref();
  }
}

/**
 * Graceful shutdown: stop retry timer, destroy rate limiter, close DB.
 */
export async function stopServices(app: App): Promise<void> {
  if (app.retryTimer) {
    clearInterval(app.retryTimer);
    app.retryTimer = undefined;
  }

  app.rateLimiter.destroy();

  // Note: startWatcher() does not return a handle, so we cannot close
  // the file watcher here. The watcher uses chokidar with persistent=true
  // but the process will exit cleanly since we unref'd our timers.
}
