#!/usr/bin/env node
import Table from 'cli-table3';
import { Command } from 'commander';
import { exec } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pc from 'picocolors';
import { config, initConfig, getConfig } from './core/config.js';
import {
  addPathContext,
  getDb,
  getStats,
  getStoredEmbeddingDim,
  getStoredModel,
  listPathContexts,
  removePathContext,
  wipeDatabaseFiles,
} from './core/db.js';
import { embedPendingChunks, getContextLength, retryFailedChunks } from './core/embedder.js';
import {
  getIndexingStatus,
  indexFile,
  indexVaultSync,
} from './core/indexer.js';
import {
  type OutputFormat,
  formatSearchXml,
  formatSearchCsv,
  formatSearchMd,
  formatSearchFiles,
  formatReadXml,
  formatReadCsv,
  formatReadMd,
  formatReadFiles,
  formatStatusXml,
  formatStatusCsv,
  formatStatusMd,
} from './formatters.js';
import { initCore, initEmbedding } from './lifecycle.js';
import { readNotes, search } from './core/searcher.js';
import { startMcpServer } from './server.js';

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
// Init helper — staged lifecycle
// ---------------------------------------------------------------------------

/**
 * Stage 1 only: opens DB. Suitable for read-only commands (search, read, status, config).
 * For write commands (reindex, serve, mcp), call initWriteMode() instead.
 */
function init(): void {
  initCore();
}

/**
 * Stage 1 + Stage 2: opens DB and sets up embedding pipeline.
 * Returns true if embedding API is available.
 */
async function initWriteMode(): Promise<boolean> {
  initCore();
  return initEmbedding();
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
function formatScoreBreakdown(scores: { semantic: number | null; bm25: number | null; fuzzy_title: number | null; hybrid: number | null }): string {
  const parts: string[] = [];
  if (scores.bm25 != null) parts.push(`bm25=${pc.cyan(scores.bm25.toFixed(2))}`);
  if (scores.fuzzy_title != null) parts.push(`fuzzy=${pc.cyan(scores.fuzzy_title.toFixed(2))}`);
  if (scores.semantic != null) parts.push(`vec=${pc.cyan(scores.semantic.toFixed(2))}`);
  if (scores.hybrid != null) parts.push(`rrf=${pc.cyan(scores.hybrid.toFixed(2))}`);
  return parts.join(' ');
}

function printSearchTable(
  results: Awaited<ReturnType<typeof search>>,
  extended: boolean,
  explain = false,
): void {
  if (explain) {
    // Explain mode: compact per-result output with score breakdown
    for (const r of results) {
      const score = colorScore(r.score);
      const matched = r.matchedBy.join('+');
      console.log(`${score}  ${pc.bold(r.path)}  [${matched}]`);
      console.log(`       ${formatScoreBreakdown(r.scores)}`);
      if (r.snippet) {
        const snip = truncateAtWord(r.snippet.replace(/\n/g, ' '), 120);
        console.log(`       ${pc.dim(snip)}`);
      }
      console.log('');
    }
    return;
  }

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

/** Resolve the effective output format from --format and --json flags. */
function resolveFormat(opts: { format?: string; json?: boolean }): OutputFormat | undefined {
  if (opts.format) return opts.format as OutputFormat;
  if (opts.json) return 'json';
  return undefined;
}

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
  format?: string;
  open?: boolean;
  extended?: boolean;
  explain?: boolean;
  rerank?: boolean;
  expand?: boolean;
  filter: string[];
  sub?: string;
  type?: string;
  after?: string;
  before?: string;
  intent?: string;
}

const program = new Command()
  .name('vault-search')
  .description('Hybrid search for your Obsidian vault')
  .version(version)
  .option('--vault <path>', 'Path to Obsidian vault')
  .option(
    '--db <path>',
    'Path to .vault-search.db (auto-discovered from CWD by default)',
  );

program.hook('preAction', async (thisCommand) => {
  const opts = thisCommand.opts();
  // Initialize layered config: CLI flags > VS_* env > config file > defaults
  const cliOverrides: Partial<{ vaultPath: string; dbPath: string }> = {};
  if (opts.vault) cliOverrides.vaultPath = opts.vault as string;
  if (opts.db) cliOverrides.dbPath = opts.db as string;
  initConfig({ cliOverrides: Object.keys(cliOverrides).length > 0 ? cliOverrides : undefined });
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
  .option('--limit <n>', 'Maximum results (default: 5 for CLI, 10 for --json/--format)')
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
  .option('--json', 'Output as JSON (shorthand for --format json)')
  .option('--format <format>', 'Output format: json|xml|csv|md|files')
  .option('--open', 'Open results in Obsidian')
  .option('--extended', 'Show tags and aliases column in output table')
  .option('--explain', 'Show per-signal score breakdown (bm25, fuzzy, semantic, hybrid)')
  .option(
    '--rerank',
    'Enable cross-encoder re-ranking (downloads ~32MB model on first use, hybrid mode only)',
  )
  .option(
    '--expand',
    'Automatic query expansion: generate variant reformulations for better recall (single-query only)',
  )
  .option('--filter <key=value>', 'Filter by frontmatter field (repeatable)', (val: string, acc: string[]) => {
    acc.push(val);
    return acc;
  }, [] as string[])
  .option('--sub <subreddit>', '[deprecated: use --filter sub=X] Filter by subreddit')
  .option('--type <noteType>', '[deprecated: use --filter type=X] Filter by note type')
  .option('--after <date>', 'Only notes created after date (YYYY-MM-DD)')
  .option('--before <date>', 'Only notes created before date (YYYY-MM-DD)')
  .option('--intent <string>', 'Disambiguation hint to bias results toward intended meaning (e.g. "web application load times")')
  .action(async (queries: string[], opts: SearchOpts) => {
    const fmt = resolveFormat(opts);

    // Empty query validation
    if (!opts.path && (queries.length === 0 || queries.every(q => q.trim() === ''))) {
      if (fmt === 'json') {
        console.log('[]');
      } else {
        console.log('No results (empty query)');
      }
      return;
    }

    const effectiveInput = opts.path ?? queries[0];
    if (!effectiveInput) {
      program.help();
      return;
    }

    init();

    // Parse --filter key=value pairs into a Record
    const filterObj: Record<string, string> = {};
    for (const f of opts.filter) {
      const [key, ...rest] = f.split('=');
      if (key && rest.length > 0) filterObj[key] = rest.join('=');
    }
    // Map deprecated --sub/--type to filter
    if (opts.sub) filterObj.sub = opts.sub;
    if (opts.type) filterObj.type = opts.type;

    // Use config defaults for mode and limit when not explicitly set
    const cfg = getConfig();
    const effectiveMode = opts.mode ?? cfg.search.defaultMode;
    // Smart default: 5 for human-readable CLI, 10 for structured formats (JSON/XML/CSV/MD/files)
    const defaultLimit = fmt ? 10 : 5;
    const effectiveLimit = opts.limit
      ? parseInt(opts.limit)
      : defaultLimit;

    const results = await search(effectiveInput, {
      mode: effectiveMode,
      scope: opts.scope.length > 0 ? opts.scope : undefined,
      limit: effectiveLimit,
      threshold: parseFloat(opts.threshold),
      tag: opts.tag.length > 0 ? opts.tag : undefined,
      related: opts.related ?? false,
      depth: parseInt(opts.depth),
      direction: opts.direction,
      snippetLength: opts.snippetLength ? parseInt(opts.snippetLength, 10) : undefined,
      notePath: opts.path,
      rerank: opts.rerank ?? false,
      queries: !opts.path && queries.length > 1 ? queries : undefined,
      expand: opts.expand ?? false,
      filter: Object.keys(filterObj).length > 0 ? filterObj : undefined,
      sub: opts.sub,
      noteType: opts.type,
      after: opts.after,
      before: opts.before,
      intent: opts.intent,
    });

    if (fmt) {
      switch (fmt) {
        case 'json':
          console.log(JSON.stringify(results, null, 2));
          break;
        case 'xml':
          console.log(formatSearchXml(results));
          break;
        case 'csv':
          console.log(formatSearchCsv(results));
          break;
        case 'md':
          console.log(formatSearchMd(results));
          break;
        case 'files':
          console.log(formatSearchFiles(results));
          break;
      }
      if (opts.open) {
        await openInObsidian(config.vaultPath, results.map((r) => r.path));
      }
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

    printSearchTable(results, opts.extended ?? false, opts.explain ?? false);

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
  .option('--json', 'Output as JSON (shorthand for --format json)')
  .option('--format <format>', 'Output format: json|xml|csv|md|files')
  .action(
    async (paths: string[], opts: { snippetLength?: string; related: boolean; json?: boolean; format?: string }) => {
      init();
      const results = readNotes(paths, {
        snippetLength: opts.snippetLength ? parseInt(opts.snippetLength, 10) : undefined,
        related: opts.related,
      });

      const fmt = resolveFormat(opts);
      if (fmt) {
        switch (fmt) {
          case 'json':
            console.log(JSON.stringify(results, null, 2));
            break;
          case 'xml':
            console.log(formatReadXml(results));
            break;
          case 'csv':
            console.log(formatReadCsv(results));
            break;
          case 'md':
            console.log(formatReadMd(results));
            break;
          case 'files':
            console.log(formatReadFiles(results));
            break;
        }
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
  .option('--json', 'Output as JSON (shorthand for --format json)')
  .option('--format <format>', 'Output format: json|xml|csv|md')
  .action(async (opts: { recent?: boolean; watch?: boolean; json?: boolean; format?: string }) => {
    init();
    const fmt = resolveFormat(opts);
    const contextLength = await getContextLength();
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

      if (fmt === 'json') {
        console.log(JSON.stringify(output, null, 2));
      } else if (fmt === 'xml') {
        console.log(formatStatusXml(output));
      } else if (fmt === 'csv') {
        console.log(formatStatusCsv(output));
      } else if (fmt === 'md') {
        console.log(formatStatusMd(output));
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
    const embeddingAvailable = await initWriteMode();
    const contextLength = await getContextLength();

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
      // Phase 1: text indexing
      console.error('Phase 1: Indexing text...');
      const indexResult = await indexVaultSync(opts.force, 'Indexing vault...');
      console.error(`Phase 1 complete: ${indexResult.indexed} indexed, ${indexResult.skipped} skipped`);

      // Phase 2: embedding
      if (embeddingAvailable) {
        console.error('Phase 2: Embedding chunks (Ctrl+C to stop, text search already works)...');
        const embedResult = await embedPendingChunks({
          onProgress: (done, total) => {
            process.stderr.write(`\rEmbedding: ${done}/${total} (${Math.round(done / total * 100)}%)`);
          },
        });
        console.error(`\nPhase 2 complete: ${embedResult.embedded} embedded, ${embedResult.failed} failed`);
      } else {
        console.error('Phase 2: Skipped (embedding API unavailable, text search works)');
      }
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
    init();
    const db = getDb();
    const total = (db.prepare('SELECT COUNT(*) as c FROM chunks').get() as { c: number }).c;
    const completed = (
      db.prepare("SELECT COUNT(*) as c FROM chunks WHERE embedding_status = 'ok'").get() as { c: number }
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
    init();
    const result = await retryFailedChunks(opts.all ? { limit: 999999, resetAll: true } : undefined);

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
  .description('Show current embedding model')
  .option('--json', 'Output as JSON')
  .action(async (opts: { json?: boolean }) => {
    init();
    const model = getStoredModel();
    const dim = getStoredEmbeddingDim();

    if (opts.json) {
      console.log(JSON.stringify({ model, dim }, null, 2));
    } else {
      if (!model) {
        console.log('No model configured yet.');
        return;
      }
      const table = new Table({ style: { head: [] } });
      table.push(
        { Model: model },
        { 'Embedding dim': String(dim ?? 'unknown') },
      );
      console.log(table.toString());
    }
  });

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

program
  .command('config')
  .description('Print effective configuration (all layers merged)')
  .option('--json', 'Output as JSON')
  .action((opts: { json?: boolean }) => {
    const cfg = getConfig();
    // Mask API key for display
    const display = {
      ...cfg,
      embedding: {
        ...cfg.embedding,
        apiKey: cfg.embedding.apiKey ? '***' : null,
      },
    };

    if (opts.json) {
      console.log(JSON.stringify(display, null, 2));
    } else {
      const table = new Table({ style: { head: [] } });
      table.push(
        { vaultPath: String(cfg.vaultPath ?? '(not set)') },
        { dbPath: cfg.dbPath },
        { configDir: cfg.configDir },
        { modelsPath: cfg.modelsPath },
        { 'embedding.provider': cfg.embedding.provider },
        { 'embedding.model': cfg.embedding.model },
        { 'embedding.quantization': cfg.embedding.quantization },
        { 'embedding.baseUrl': String(cfg.embedding.baseUrl ?? '(not set)') },
        { 'embedding.apiKey': cfg.embedding.apiKey ? '***' : '(not set)' },
        { 'embedding.rpm': String(cfg.embedding.rpm) },
        { 'search.defaultMode': cfg.search.defaultMode },
        { 'search.defaultLimit': String(cfg.search.defaultLimit) },
        { 'filters.fields': cfg.filters.fields.length > 0 ? cfg.filters.fields.join(', ') : '(none)' },
        { 'chunking.mode': cfg.chunking.mode },
        { 'chunking.frontmatterFields': cfg.chunking.frontmatterFields.join(', ') },
        { ignorePatterns: cfg.ignorePatterns.join(', ') },
        { rerankerModel: cfg.rerankerModel },
        { batchSize: String(cfg.batchSize) },
        { debounce: String(cfg.debounce) },
        { embeddingRetryInterval: String(cfg.embeddingRetryInterval) },
      );
      console.log(table.toString());
    }
  });

// ---------------------------------------------------------------------------
// context (subcommand group)
// ---------------------------------------------------------------------------

const contextCmd = program
  .command('context')
  .description('Manage path context descriptions for directories');

contextCmd
  .command('add <path> <description>')
  .description('Add or update a context description for a directory path')
  .action((ctxPath: string, description: string) => {
    init();
    addPathContext(ctxPath, description);
    console.log(`Context set for "${ctxPath}": ${description}`);
  });

contextCmd
  .command('remove <path>')
  .description('Remove a context description for a directory path')
  .action((ctxPath: string) => {
    init();
    const removed = removePathContext(ctxPath);
    if (removed) {
      console.log(`Context removed for "${ctxPath}"`);
    } else {
      console.log(`No context found for "${ctxPath}"`);
    }
  });

contextCmd
  .command('list')
  .description('List all path context descriptions')
  .option('--json', 'Output as JSON')
  .action((opts: { json?: boolean }) => {
    init();
    const contexts = listPathContexts();

    if (opts.json) {
      console.log(JSON.stringify(contexts, null, 2));
      return;
    }

    if (contexts.length === 0) {
      console.log('No path contexts configured.');
      return;
    }

    const table = new Table({
      head: ['PATH', 'DESCRIPTION'],
      colWidths: [35, 55],
      wordWrap: true,
      style: { head: [] },
    });
    for (const ctx of contexts) {
      table.push([ctx.path, ctx.description]);
    }
    console.log(table.toString());
  });

// ---------------------------------------------------------------------------
// serve (HTTP mode — MCP server with SSE transport + health/status endpoints)
// ---------------------------------------------------------------------------

program
  .command('serve')
  .description('Start MCP server with HTTP/SSE transport')
  .option('--port <n>', 'HTTP port', '11236')
  .option('--stdio', 'Use MCP stdio transport (same as "mcp" command)')
  .action(async (opts: { port: string; stdio?: boolean }) => {
    if (opts.stdio) {
      await startMcpServer('stdio');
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
