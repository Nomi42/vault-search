import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { config, getConfig } from './core/config.js';
import { openDb, getDb, initVecTable, getStoredEmbeddingDim, addPathContext } from './core/db.js';
import { log, progress, progressDone } from './core/logger.js';
import { initRateLimiter } from './core/rate-limiter.js';
import { getContextLength, getEmbeddingDim, primeEmbeddingDim, probeEmbeddingApi, embedPendingChunks, retryFailedChunks } from './core/embedder.js';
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

  // Load path contexts from config file into DB (upsert)
  if (cfg.contexts && Object.keys(cfg.contexts).length > 0) {
    for (const [ctxPath, description] of Object.entries(cfg.contexts)) {
      addPathContext(ctxPath, description);
    }
  }
}

/** Stage 2: rate limiter + embedding setup. Required by reindex/serve/mcp. */
export async function initEmbedding(): Promise<boolean> {
  initRateLimiter(getConfig().embedding.rpm);

  const storedDim = getStoredEmbeddingDim();
  if (storedDim !== null) {
    primeEmbeddingDim(storedDim);
    initVecTable(storedDim);
    // Ensure model name is always written (fixes status showing null)
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('embedding_model', ?)").run(getConfig().embedding.model);
    return true;
  }

  try {
    const cfg = getConfig();
    let dim: number;
    if (cfg.embedding.provider === 'onnx') {
      // ONNX: load model in-process and probe dimension
      log('info', 'lifecycle', `Loading ONNX model: ${cfg.embedding.model}...`);
      dim = await getEmbeddingDim();
    } else {
      // API: probe remote endpoint
      const result = await probeEmbeddingApi(config);
      dim = result.dim;
    }
    primeEmbeddingDim(dim);
    initVecTable(dim);
    getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('embedding_model', ?)").run(cfg.embedding.model);
    return true;
  } catch (err) {
    log('warn', 'lifecycle', `Embedding unavailable, starting in text-search-only mode: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Stage 3: background services. Required by serve/mcp.
 *  @param embeddingAvailable — pass result of initEmbedding(). If false, skip Phase 2.
 */
export async function startServices(embeddingAvailable = true): Promise<App> {
  const contextLength = await getContextLength();

  // Phase 1: incremental vault scan (queues files, returns before completion)
  await startBackgroundIndexing(contextLength);

  // Wait for Phase 1 to finish producing chunks before starting Phase 2
  const waitForIndexing = async () => {
    const { getIndexingStatus } = await import('./core/indexer.js');
    while (true) {
      const status = getIndexingStatus();
      if (status.queued === 0 && status.processed > 0) break;
      if (status.queued === 0 && status.processed === 0) {
        // Nothing to index — still wait a moment in case queue hasn't populated
        await new Promise(r => setTimeout(r, 2000));
        const recheck = getIndexingStatus();
        if (recheck.queued === 0) break;
      }
      await new Promise(r => setTimeout(r, 1000));
    }
  };

  // Phase 2: embed pending chunks, then retry all failed (self-heal on restart)
  if (embeddingAvailable) waitForIndexing().then(async () => {
    const phase2 = await embedPendingChunks({
      onProgress: (done, total) => {
        progress('embedding', `${done}/${total} (${Math.round(done/total*100)}%)`);
      },
    });
    progressDone();
    if (phase2.embedded > 0 || phase2.failed > 0) {
      log('info', 'embedding', `Phase 2 complete: ${phase2.embedded} embedded, ${phase2.failed} failed`);
    }
    // Startup retry sweep: reset all fail_counts and retry everything once.
    // On new deployments, previously-failed chunks may now succeed with updated code.
    const retry = await retryFailedChunks({ resetAll: true });
    if (retry.succeeded > 0 || retry.failed > 0) {
      log('info', 'embedding', `Startup retry: ${retry.succeeded} succeeded, ${retry.failed} failed`);
    }
  }).catch(err => {
    log('warn', 'lifecycle', `background embedding error: ${err instanceof Error ? err.message : String(err)}`);
  });

  // File watcher
  startWatcher(contextLength);

  // Retry timer: process both failed and pending chunks periodically
  // (safety net for any pending chunks missed by the watcher embed trigger)
  const retryTimer = setInterval(
    () => {
      embedPendingChunks().catch(() => {});
      retryFailedChunks().catch(() => {});
    },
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
