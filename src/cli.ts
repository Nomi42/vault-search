#!/usr/bin/env node
import Database from 'better-sqlite3';
import Table from 'cli-table3';
import { Command } from 'commander';
import { exec } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pc from 'picocolors';
import { config } from './core/config.js';
import {
  applyDbConfigDefaults,
  checkModelChanged,
  getDb,
  getRegisteredModels,
  getStats,
  getStoredEmbeddingDim,
  getStoredModel,
  initVecTable,
  openDb,
  saveConfigMeta,
  wipeDatabaseFiles,
} from './core/db.js';
import { LOCAL_MODEL, getContextLength, getEmbeddingDim, primeEmbeddingDim, retryFailedChunks } from './core/embedder.js';
import {
  getIndexingStatus,
  indexFile,
  indexVaultSync,
  startBackgroundIndexing,
  startWatcher,
} from './core/indexer.js';
import { createApp, startServices } from './lifecycle.js';
import { readNotes, search } from './core/searcher.js';
import { startMcpServer } from './server.js';
import { handleStdioLine } from './stdio-server.js';

const execAsync = promisify(exec);

const _dir = path.dirname(fileURLToPath(import.meta.url));
const _pkgPath = existsSync(path.resolve(_dir, '../package.json'))
  ? path.resolve(_dir, '../package.json')
  : path.resolve(_dir, '../../package.json');
const { version } = JSON.parse(readFileSync(_pkgPath, 'utf-8')) as { version: string };

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

/** Truncate text at a word boundary, appending '...' if cut */
function truncateAtWord(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > maxLen * 0.7 ? cut.slice(0, lastSpace) : cut) + '...';
}

async function openInObsidian(vaultPath: string, notePaths: string[]): Promise<void> {
  const vaultName = path.basename(vaultPath);
  const obsidianPath =
    process.platform === 'darwin'
      ? '/Applications/Obsidian.app/Contents/MacOS/obsidian'
      : 'obsidian';

  for (const notePath of notePaths) {
    if (!notePath) continue;
    const normalizedPath = notePath.normalize('NFC');
    const escapedPath = normalizedPath.replace(/"/g, '\\"');
    const cmd = `"${obsidianPath}" open "vault=${vaultName}" "path=${escapedPath}" newtab`;

    try {
      await execAsync(cmd);
    } catch (err) {
      console.error(
        `Failed to open ${notePath}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Config discovery
// ---------------------------------------------------------------------------

/** Walk up from cwd looking for a file/dir with the given name. */
function walkUpFind(name: string): string | undefined {
  let dir = process.cwd();
  while (true) {
    if (existsSync(path.join(dir, name))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Find .vault-search.db by walking up from dir, read vault_path / api_base_url
 * / api_model from its settings table, and inject them into process.env.
 */
function discoverConfig(dbPathOpt?: string): void {
  let dbFile: string | undefined = dbPathOpt;

  if (!dbFile) {
    const vaultDir = walkUpFind('.vault-search.db');
    if (vaultDir) dbFile = path.join(vaultDir, '.vault-search.db');
  }

  if (!dbFile) {
    if (!process.env.VAULT_PATH) {
      const inferredVault = walkUpFind('.obsidian');
      if (inferredVault) {
        process.env.VAULT_PATH = inferredVault;
      } else {
        console.error(
          'Error: Could not find .vault-search.db\n' +
            'Run this command from inside your Obsidian vault, use --db <path>, or set VAULT_PATH.',
        );
        process.exit(1);
      }
    }
    return;
  }

  try {
    const db = new Database(dbFile, { readonly: true });
    const get = (key: string) =>
      (
        db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
          | { value: string }
          | undefined
      )?.value;

    const vaultPath = get('vault_path');
    const apiBaseUrl = get('api_base_url');
    const apiModel = get('api_model');
    const ignorePatternsJson = get('ignore_patterns');
    db.close();

    if (vaultPath && !process.env.VAULT_PATH) {
      process.env.VAULT_PATH = vaultPath;
    }
    if (apiBaseUrl && apiBaseUrl !== 'https://api.openai.com/v1' && !process.env.OPENAI_BASE_URL) {
      process.env.OPENAI_BASE_URL = apiBaseUrl;
    }
    if (apiModel && !process.env.OPENAI_EMBEDDING_MODEL) {
      process.env.OPENAI_EMBEDDING_MODEL = apiModel;
    }
    if (ignorePatternsJson && !process.env.OBSIDIAN_IGNORE_PATTERNS) {
      try {
        const patterns = JSON.parse(ignorePatternsJson) as string[];
        process.env.OBSIDIAN_IGNORE_PATTERNS = patterns.join(',');
      } catch {
        // Invalid JSON, ignore
      }
    }

    if (!process.env.VAULT_PATH) {
      process.env.VAULT_PATH = path.dirname(dbFile);
    }
  } catch {
    // DB unreadable — let normal startup errors surface
  }
}

// ---------------------------------------------------------------------------
// Init helper (used by CLI commands that need the old-style DB init)
// ---------------------------------------------------------------------------

async function init({ allowWipe = false }: { allowWipe?: boolean } = {}) {
  openDb();
  applyDbConfigDefaults();

  saveConfigMeta({
    vaultPath: config.vaultPath,
    apiBaseUrl: config.apiBaseUrl,
    apiModel: config.apiModel,
  });

  const modelName =
    config.apiKey || process.env.OPENAI_BASE_URL ? config.apiModel : `local:${LOCAL_MODEL}`;
  if (allowWipe) {
    checkModelChanged(modelName);
  } else {
    const stored = getStoredModel();
    if (stored && stored !== modelName) {
      process.stderr.write(
        `[warn] Embedding model mismatch: DB has "${stored}", current env has "${modelName}". Semantic search may be degraded. Run reindex to rebuild vectors.\n`,
      );
    }
  }

  const storedDim = getStoredEmbeddingDim();
  const [contextLength, apiDim] = await Promise.all([
    getContextLength(),
    storedDim === null
      ? getEmbeddingDim().catch((err: unknown) => {
          console.error(
            '[cli] embedding API unavailable — semantic search and indexing disabled,' +
              ' fulltext/title search still works:',
            err instanceof Error ? err.message : String(err),
          );
          return null;
        })
      : Promise.resolve(null),
  ]);
  const embeddingDim = storedDim ?? apiDim;
  if (embeddingDim !== null) {
    primeEmbeddingDim(embeddingDim);
    initVecTable(embeddingDim);
  }
  return contextLength;
}

// ---------------------------------------------------------------------------
// Output formatting
// ---------------------------------------------------------------------------

/** Color-code a score value based on relevance thresholds. */
function colorScore(score: number): string {
  const s = score.toFixed(2);
  if (score >= 0.8) return pc.green(s);
  if (score >= 0.5) return pc.yellow(s);
  if (score >= 0.2) return s;
  return pc.blackBright(s);
}

/** Format tags and aliases into a single TAGS/ALIASES cell for --extended output. */
function formatMeta(r: { tags: string[]; aliases: string[] }): string {
  return [...r.tags.map((t) => `#${t}`), ...r.aliases].join('\n');
}

/** Build and print the related-mode depth table. */
function printRelatedTable(
  results: Awaited<ReturnType<typeof search>>,
  extended: boolean,
): void {
  const table = extended
    ? new Table({
        head: ['DEPTH', 'PATH', 'TAGS/ALIASES', 'SNIPPET'],
        colWidths: [7, 40, 20, 40],
        wordWrap: true,
        style: { head: [] },
      })
    : new Table({
        head: ['DEPTH', 'PATH', 'SNIPPET'],
        colWidths: [7, 45, 55],
        wordWrap: true,
        style: { head: [] },
      });
  for (const r of results) {
    const d = r.depth ?? 0;
    const depthStr = d === 0 ? ' 0 ●' : d > 0 ? `+${d}` : `${d}`;
    const context = r.snippet
      ? truncateAtWord(r.snippet.replace(/\t/g, ' ').replace(/ {2,}/g, ' '), 160)
      : r.title;
    if (extended) {
      table.push([depthStr, r.path, formatMeta(r), context]);
    } else {
      table.push([depthStr, r.path, context]);
    }
  }
  console.log(table.toString());
}

/** Build and print the normal search results table. */
function printSearchTable(
  results: Awaited<ReturnType<typeof search>>,
  extended: boolean,
): void {
  const hasSnippets = results.some((r) => (r.snippet ?? '').trim().length > 0);
  let table: InstanceType<typeof Table>;
  if (extended && hasSnippets) {
    table = new Table({
      head: ['SCORE', 'PATH', 'TAGS/ALIASES', 'SNIPPET'],
      colWidths: [7, 38, 20, 47],
      wordWrap: true,
      style: { head: [] },
    });
  } else if (extended) {
    table = new Table({
      head: ['SCORE', 'PATH', 'TAGS/ALIASES'],
      colWidths: [7, 50, 25],
      wordWrap: true,
      style: { head: [] },
    });
  } else if (hasSnippets) {
    table = new Table({
      head: ['SCORE', 'PATH', 'SNIPPET'],
      colWidths: [7, 45, 60],
      wordWrap: true,
      style: { head: [] },
    });
  } else {
    table = new Table({
      head: ['SCORE', 'PATH'],
      colWidths: [7, 60],
      wordWrap: true,
      style: { head: [] },
    });
  }
  for (const r of results) {
    if (extended && hasSnippets) {
      table.push([colorScore(r.score), r.path, formatMeta(r), r.snippet ?? '']);
    } else if (extended) {
      table.push([colorScore(r.score), r.path, formatMeta(r)]);
    } else if (hasSnippets) {
      table.push([colorScore(r.score), r.path, r.snippet ?? '']);
    } else {
      table.push([colorScore(r.score), r.path]);
    }
  }
  console.log(table.toString());
}

// ---------------------------------------------------------------------------
// CLI program
// ---------------------------------------------------------------------------

interface SearchOpts {
  path?: string;
  mode?: 'hybrid' | 'semantic' | 'fulltext' | 'title';
  scope: string[];
  limit: string;
  threshold: string;
  tag: string[];
  related?: boolean;
  depth: string;
  direction?: 'outgoing' | 'backlinks' | 'both';
  snippetLength?: string;
  json?: boolean;
  open?: boolean;
  extended?: boolean;
  rerank?: boolean;
}

const program = new Command()
  .name('vault-search')
  .description('Hybrid search for your Obsidian vault')
  .version(version)
  .option(
    '--db <path>',
    'Path to .vault-search.db (auto-discovered from CWD by default)',
  );

program.hook('preAction', async (thisCommand) => {
  const opts = thisCommand.opts();
  discoverConfig(opts.db as string | undefined);
});

// ---------------------------------------------------------------------------
// search (default command)
// ---------------------------------------------------------------------------

program
  .command('search [queries...]', { isDefault: true })
  .description('Search the vault (default command). Pass multiple queries for fan-out search.')
  .option(
    '--mode <mode>',
    'Search mode: hybrid|semantic|fulltext|title (applies to text search only)',
    'hybrid',
  )
  .option(
    '--path <path>',
    'Note path for semantic similarity search — always semantic, ignores --mode',
  )
  .option(
    '--scope <scope>',
    'Limit to subfolder(s). Repeatable; prefix with "-" to exclude',
    (v: string, a: string[]) => [...a, v],
    [] as string[],
  )
  .option('--limit <n>', 'Maximum results', '10')
  .option('--threshold <n>', 'Minimum score threshold 0..1', '0')
  .option(
    '--tag <tag>',
    'Filter by tag. Repeatable; prefix with "-" to exclude',
    (v: string, a: string[]) => [...a, v],
    [] as string[],
  )
  .option('--related', 'Graph traversal: show notes linked to/from this note (path input only)')
  .option('--depth <n>', 'Traversal depth for --related mode', '1')
  .option(
    '--direction <direction>',
    'Direction for --related: outgoing|backlinks|both (default: both)',
  )
  .option('--snippet-length <n>', 'Max snippet length in characters (default: 300)')
  .option('--json', 'Output as JSON')
  .option('--open', 'Open results in Obsidian')
  .option('--extended', 'Show tags and aliases column in output table')
  .option(
    '--rerank',
    'Enable cross-encoder re-ranking (downloads ~32MB model on first use, hybrid mode only)',
  )
  .action(async (queries: string[], opts: SearchOpts) => {
    const effectiveInput = opts.path ?? queries[0];
    if (!effectiveInput) {
      program.help();
      return;
    }

    await init();

    const results = await search(effectiveInput, {
      mode: opts.mode,
      scope: opts.scope.length > 0 ? opts.scope : undefined,
      limit: parseInt(opts.limit),
      threshold: parseFloat(opts.threshold),
      tag: opts.tag.length > 0 ? opts.tag : undefined,
      related: opts.related ?? false,
      depth: parseInt(opts.depth),
      direction: opts.direction,
      snippetLength: opts.snippetLength ? parseInt(opts.snippetLength, 10) : undefined,
      notePath: opts.path,
      rerank: opts.rerank ?? false,
      queries: !opts.path && queries.length > 1 ? queries : undefined,
    });

    if (opts.json) {
      console.log(JSON.stringify(results, null, 2));
      return;
    }

    if (results.length === 0) {
      console.log('No results found.');
      return;
    }

    if (opts.related) {
      printRelatedTable(results, opts.extended ?? false);
      if (opts.open) {
        await openInObsidian(config.vaultPath, results.map((r) => r.path));
      }
      return;
    }

    printSearchTable(results, opts.extended ?? false);

    if (opts.open) {
      await openInObsidian(config.vaultPath, results.map((r) => r.path));
    }
  });

// ---------------------------------------------------------------------------
// read
// ---------------------------------------------------------------------------

program
  .command('read <paths...>')
  .description('Read note(s) by vault-relative path and print enriched content')
  .option('--snippet-length <n>', 'Max characters of content per note')
  .option('--no-related', 'Skip links and backlinks lookup')
  .option('--json', 'Output as JSON')
  .action(
    async (paths: string[], opts: { snippetLength?: string; related: boolean; json?: boolean }) => {
      await init();
      const results = readNotes(paths, {
        snippetLength: opts.snippetLength ? parseInt(opts.snippetLength, 10) : undefined,
        related: opts.related,
      });

      if (opts.json) {
        console.log(JSON.stringify(results, null, 2));
        return;
      }

      const multi = results.length > 1;
      for (const r of results) {
        if (multi) {
          const header = `── ${r.path} `;
          const line = header + '─'.repeat(Math.max(0, 72 - header.length));
          console.log(`\n${line}\n`);
        }
        if (!r.found) {
          console.log(multi ? 'Not found.' : `Note "${r.path}" not found.`);
          if (r.suggestions.length > 0) {
            console.log('Did you mean:');
            for (const s of r.suggestions) {
              console.log(`  · ${s}`);
            }
          }
          continue;
        }
        process.stdout.write(r.content);
        if (!r.content.endsWith('\n')) process.stdout.write('\n');
      }
    },
  );

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

program
  .command('status')
  .description('Show indexing status and configuration')
  .option('--recent', 'Include recent activity log')
  .option('--watch', 'Live refresh (re-prints every 2s)')
  .option('--json', 'Output as JSON')
  .action(async (opts: { recent?: boolean; watch?: boolean; json?: boolean }) => {
    const contextLength = await init();
    const printStatus = () => {
      const stats = getStats();
      const indexingStatus = getIndexingStatus();
      const output: Record<string, unknown> = {
        vault: config.vaultPath,
        total: stats.total,
        indexed: stats.indexed,
        pending: stats.pending + indexingStatus.queued,
        chunks: stats.chunks,
        links: stats.links,
        last_indexed: stats.lastIndexed,
        db_size_mb:
          stats.dbSizeBytes !== null ? Math.round((stats.dbSizeBytes / 1024 / 1024) * 10) / 10 : null,
        model: stats.embeddingModel,
        embedding_dim: stats.embeddingDim,
        context_length: contextLength,
        version,
        ignore_patterns: config.ignorePatterns,
      };
      if (opts.recent) {
        output.recent_activity = stats.recentActivity;
      }

      if (opts.json) {
        console.log(JSON.stringify(output, null, 2));
      } else {
        const table = new Table({ style: { head: [] } });
        table.push(
          { Vault: String(output.vault) },
          { 'Total notes': String(output.total) },
          { Indexed: String(output.indexed) },
          { Pending: String(output.pending) },
          { Chunks: String(output.chunks) },
          { Links: String(output.links) },
          { 'Last indexed': String(output.last_indexed ?? 'never') },
          { 'DB size': output.db_size_mb !== null ? `${output.db_size_mb} MB` : 'n/a' },
          { Model: String(output.model ?? 'none') },
          { 'Embedding dim': String(output.embedding_dim ?? 'n/a') },
          { 'Context length': String(output.context_length) },
          { Version: String(output.version) },
        );
        console.log(table.toString());
        if (stats.failedChunks > 0) {
          console.warn(
            `Warning: ${stats.failedChunks} chunk(s) have no embeddings (text search still works)`,
          );
        }
      }
    };

    printStatus();

    if (opts.watch) {
      setInterval(() => {
        process.stdout.write('\x1B[2J\x1B[H'); // clear screen
        printStatus();
      }, 2000);
    }
  });

// ---------------------------------------------------------------------------
// reindex
// ---------------------------------------------------------------------------

program
  .command('reindex [path]')
  .description('Reindex the vault or a specific file')
  .option('--force', 'Force full rebuild (wipe and re-create database)')
  .option('--json', 'Output as JSON')
  .action(async (filePath: string | undefined, opts: { force?: boolean; json?: boolean }) => {
    // On a fresh install (no DB yet), always do a full reindex
    if (!filePath && !existsSync(config.dbPath)) {
      opts.force = true;
    }
    if (opts.force && !filePath) {
      wipeDatabaseFiles();
    }
    const contextLength = await init({ allowWipe: true });

    if (filePath) {
      const fullPath = path.join(config.vaultPath, filePath);
      const status = await indexFile(fullPath, contextLength, opts.force);
      const result =
        status === 'indexed'
          ? { indexed: 1, skipped: 0, errors: [] }
          : status === 'skipped'
            ? { indexed: 0, skipped: 1, errors: [] }
            : {
                indexed: 0,
                skipped: 0,
                errors: [
                  {
                    path: filePath,
                    error: typeof status === 'object' ? status.error : 'indexing failed',
                  },
                ],
              };

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (result.indexed > 0) console.log(pc.green(`Indexed: ${filePath}`));
        else if (result.skipped > 0) console.log(pc.yellow(`Skipped (unchanged): ${filePath}`));
        else console.log(pc.red(`Error: ${result.errors[0]?.error ?? 'unknown'}`));
      }
    } else {
      const header = opts.force ? 'Recreating database and indexing vault...' : 'Indexing vault...';
      await indexVaultSync(opts.force, header);
    }
  });

// ---------------------------------------------------------------------------
// embeddings (subcommand group)
// ---------------------------------------------------------------------------

const embeddingsCmd = program
  .command('embeddings')
  .description('Manage embedding vectors');

embeddingsCmd
  .command('status')
  .description('Show embedding status (pending, failed, completed counts)')
  .option('--json', 'Output as JSON')
  .action(async (opts: { json?: boolean }) => {
    await init();
    const db = getDb();
    const total = (db.prepare('SELECT COUNT(*) as c FROM chunks').get() as { c: number }).c;
    const completed = (
      db.prepare("SELECT COUNT(*) as c FROM chunks WHERE embedding_status = 'done'").get() as { c: number }
    ).c;
    const pending = (
      db.prepare("SELECT COUNT(*) as c FROM chunks WHERE embedding_status = 'pending'").get() as { c: number }
    ).c;
    const failed = (
      db.prepare("SELECT COUNT(*) as c FROM chunks WHERE embedding_status = 'failed'").get() as { c: number }
    ).c;

    const result = { total, completed, pending, failed };

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const table = new Table({ style: { head: [] } });
      table.push(
        { 'Total chunks': String(total) },
        { Completed: pc.green(String(completed)) },
        { Pending: pending > 0 ? pc.yellow(String(pending)) : String(pending) },
        { Failed: failed > 0 ? pc.red(String(failed)) : String(failed) },
      );
      console.log(table.toString());
    }
  });

embeddingsCmd
  .command('retry')
  .description('Retry failed embedding chunks')
  .option('--all', 'Retry all failed chunks (no batch limit)')
  .option('--json', 'Output as JSON')
  .action(async (opts: { all?: boolean; json?: boolean }) => {
    await init();
    const db = getDb();
    const result = await retryFailedChunks(db, {
      limit: opts.all ? 999999 : 50,
    });

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `Retry complete: ${pc.green(String(result.succeeded))} succeeded, ` +
          `${result.failed > 0 ? pc.red(String(result.failed)) : String(result.failed)} failed, ` +
          `${result.remaining} remaining`,
      );
    }
  });

// ---------------------------------------------------------------------------
// models (subcommand group)
// ---------------------------------------------------------------------------

const modelsCmd = program
  .command('models')
  .description('Manage embedding models');

modelsCmd
  .command('list')
  .description('List registered embedding models')
  .option('--json', 'Output as JSON')
  .action(async (opts: { json?: boolean }) => {
    await init();
    const db = getDb();
    const models = getRegisteredModels(db);

    if (opts.json) {
      console.log(JSON.stringify(models, null, 2));
    } else {
      if (models.length === 0) {
        console.log('No models registered yet.');
        return;
      }
      const table = new Table({
        head: ['NAME', 'DIM', 'VEC TABLE'],
        style: { head: [] },
      });
      for (const m of models) {
        table.push([m.name, String(m.dim), m.vec_table]);
      }
      console.log(table.toString());
    }
  });

modelsCmd
  .command('gc')
  .description('Garbage-collect orphaned model vec tables')
  .option('--json', 'Output as JSON')
  .action(async (opts: { json?: boolean }) => {
    await init();
    const db = getDb();
    const models = getRegisteredModels(db);
    const currentModel = getStoredModel();
    const removed: string[] = [];

    for (const m of models) {
      if (m.name !== currentModel) {
        try {
          db.exec(`DROP TABLE IF EXISTS "${m.vec_table}"`);
          db.prepare('DELETE FROM embedding_models WHERE name = ?').run(m.name);
          removed.push(m.name);
        } catch (err) {
          console.error(`Failed to remove model ${m.name}:`, err instanceof Error ? err.message : String(err));
        }
      }
    }

    if (opts.json) {
      console.log(JSON.stringify({ removed, kept: currentModel }, null, 2));
    } else {
      if (removed.length === 0) {
        console.log('No orphaned models to clean up.');
      } else {
        console.log(`Removed ${removed.length} orphaned model(s): ${removed.join(', ')}`);
      }
      if (currentModel) {
        console.log(`Current model: ${currentModel}`);
      }
    }
  });

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

program
  .command('config')
  .description('Print effective configuration')
  .option('--json', 'Output as JSON')
  .action((opts: { json?: boolean }) => {
    // Don't need full init — just discover config and print
    const effectiveConfig: Record<string, unknown> = {
      vaultPath: config.vaultPath,
      dbPath: config.dbPath,
      apiBaseUrl: config.apiBaseUrl,
      apiModel: config.apiModel,
      apiKey: config.apiKey ? '***' : undefined,
      embeddingRpm: config.embeddingRpm,
      embeddingRetryInterval: config.embeddingRetryInterval,
      chunkingMode: config.chunkingMode,
      chunkWholeDocThreshold: config.chunkWholeDocThreshold,
      chunkFrontmatterFields: config.chunkFrontmatterFields,
      ignorePatterns: config.ignorePatterns,
      rerankerModel: config.rerankerModel,
      chunkContextFallback: config.chunkContextFallback,
      chunkOverlap: config.chunkOverlap,
      chunkMinLength: config.chunkMinLength,
      batchSize: config.batchSize,
      debounce: config.debounce,
    };

    if (opts.json) {
      console.log(JSON.stringify(effectiveConfig, null, 2));
    } else {
      const table = new Table({ style: { head: [] } });
      for (const [key, value] of Object.entries(effectiveConfig)) {
        if (value === undefined) continue;
        const display = Array.isArray(value) ? value.join(', ') : String(value);
        table.push({ [key]: display });
      }
      console.log(table.toString());
    }
  });

// ---------------------------------------------------------------------------
// serve (HTTP mode — MCP server with SSE transport + health/status endpoints)
// ---------------------------------------------------------------------------

program
  .command('serve')
  .description('Start MCP server with HTTP/SSE transport')
  .option('--port <n>', 'HTTP port', '11236')
  .option('--stdio', 'Use JSON-over-stdin/stdout transport (legacy, prefer "mcp" command)')
  .action(async (opts: { port: string; stdio?: boolean }) => {
    if (opts.stdio) {
      // Legacy stdio serve mode (for Obsidian plugin IPC)
      await init();
      const contextLength = await getContextLength();
      startBackgroundIndexing(contextLength).catch((err) => {
        process.stderr.write(`[serve] background indexing error: ${String(err)}\n`);
      });
      startWatcher(contextLength);
      process.stdout.write(JSON.stringify({ ready: true }) + '\n');

      const { createInterface } = await import('node:readline');
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      for await (const line of rl) {
        await handleStdioLine(line, search, (s) => process.stdout.write(s + '\n'));
      }
      return;
    }

    await startMcpServer('http', parseInt(opts.port));
  });

// ---------------------------------------------------------------------------
// mcp (stdio mode — standard MCP transport for Claude Desktop, Cursor, etc.)
// ---------------------------------------------------------------------------

program
  .command('mcp')
  .description('Start MCP server with stdio transport (for Claude Desktop, Cursor, etc.)')
  .action(async () => {
    await startMcpServer('stdio');
  });

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

program.parseAsync(process.argv).catch((err) => {
  console.error('Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
