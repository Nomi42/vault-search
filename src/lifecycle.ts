import { config } from './core/config.js';
import { openDb } from './core/db.js';

export interface App {
  config: typeof config;
  // searcher, indexer, embedder added in later tasks
}

export async function createApp(): Promise<App> {
  openDb();
  return { config };
}

export async function startServices(_app: App): Promise<void> {
  // will add watcher, retry timer, background indexing in later tasks
}

export async function stopServices(_app: App): Promise<void> {
  // will add graceful shutdown
}
