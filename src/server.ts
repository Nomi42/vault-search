import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import express from 'express';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, initConfig, getConfig } from './core/config.js';
import { log } from './core/logger.js';
import {
  getDb,
  getStats,
  getStoredEmbeddingDim,
  getStoredModel,
  initVecTable,
  openDb,
  saveConfigMeta,
  wipeDatabaseFiles,
} from './core/db.js';
import { getContextLength, getEmbeddingDim, primeEmbeddingDim } from './core/embedder.js';
import {
  indexFile,
  indexVaultSync,
  populateMissingLinks,
  startBackgroundIndexing,
  startWatcher,
} from './core/indexer.js';
import { readNotes, search } from './core/searcher.js';
import { initCore, initEmbedding, startServices, stopServices, type App } from './lifecycle.js';

const _dir = dirname(fileURLToPath(import.meta.url));
const _pkgPath = existsSync(resolve(_dir, '../package.json'))
  ? resolve(_dir, '../package.json')
  : resolve(_dir, '../../package.json');
const { version } = JSON.parse(readFileSync(_pkgPath, 'utf-8')) as { version: string };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Parses a value that should be string | string[].
 * Some LLMs serialize arrays as JSON strings (e.g. `'["a","b"]'`); this handles both forms.
 */
// eslint-disable-next-line sonarjs/function-return-type -- union return type is intentional; callers accept string | string[] | undefined
function parseArrayParam(val: unknown): string | string[] | undefined {
  if (val === undefined || val === null) return undefined;
  if (Array.isArray(val)) return val as string[];
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.startsWith('[')) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- JSON.parse return type is unavoidably any
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed as string[];
      } catch {
        // not a valid JSON array — treat as plain string
      }
    }
    return trimmed || undefined;
  }
  return undefined;
}

async function handleReindex(
  a: Record<string, unknown>,
  contextLength: number,
  modelName: string,
  embeddingDim: number | null,
): Promise<{ indexed: number; skipped: number; errors: unknown[] }> {
  if (a.path) {
    const fullPath = join(config.vaultPath, a.path as string);
    const status = await indexFile(fullPath, contextLength, Boolean(a.force));
    if (status === 'indexed') return { indexed: 1, skipped: 0, errors: [] };
    if (status === 'skipped') return { indexed: 0, skipped: 1, errors: [] };
    return {
      indexed: 0,
      skipped: 0,
      errors: [
        {
          path: a.path as string,
          error: typeof status === 'object' ? status.error : 'indexing failed',
        },
      ],
    };
  }
  if (a.force) {
    resetDbForForceReindex(modelName, embeddingDim);
  }
  const header = a.force ? 'Recreating database and indexing vault...' : 'Indexing vault...';
  return indexVaultSync(Boolean(a.force), header);
}

function resetDbForForceReindex(modelName: string, embeddingDim: number | null): void {
  wipeDatabaseFiles();
  openDb();
  saveConfigMeta({
    vaultPath: config.vaultPath,
    apiBaseUrl: config.apiBaseUrl,
    apiModel: config.apiModel,
  });
  getDb()
    .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('embedding_model', ?)")
    .run(modelName);
  if (embeddingDim !== null) {
    initVecTable(embeddingDim);
  }
}

/**
 * Build the status data object used by both the MCP status tool and the HTTP /status endpoint.
 */
function getStatusData(contextLength: number): Record<string, unknown> {
  const stats = getStats();
  return {
    vault: config.vaultPath,
    total: stats.total,
    indexed: stats.indexed,
    chunks: stats.chunks,
    embedded: stats.embedded,
    pending: stats.pendingChunks,
    failed: stats.failedChunks,
    model: stats.embeddingModel,
    embedding_dim: stats.embeddingDim,
    context_length: contextLength,
    db_size_mb:
      stats.dbSizeBytes !== null
        ? Math.round((stats.dbSizeBytes / 1024 / 1024) * 10) / 10
        : null,
    version,
  };
}

// ---------------------------------------------------------------------------
// Tool definitions (JSON Schema — no zod dependency)
// ---------------------------------------------------------------------------

const TOOL_DEFINITIONS = [
  {
    name: 'search',
    description:
      "Search the user's personal Obsidian knowledge base — their notes, ideas, and research. " +
      'Use this tool whenever the user asks about something they may have written about, wants to find related notes, or wants to explore their knowledge graph. ' +
      "Use 'query' for text search across all notes (default mode 'hybrid' combines BM25 keyword matching, fuzzy title, and semantic embeddings — best for almost all queries; ranks by how thoroughly notes cover the topic). " +
      "Use 'path' to find semantically similar notes to a given note path. " +
      "Use 'path' + 'related: true' to traverse the knowledge graph (outgoing links and backlinks). " +
      "Each result includes a 'rank' field (1 = best match). " +
      'Score guide: 0.8–1.0 = highly relevant, 0.5–0.8 = moderately relevant, 0.2–0.5 = somewhat relevant, below 0.2 = low relevance. ' +
      'Tip: when enriching a specific note with related content, that note itself often appears as rank 1 — skip it. ' +
      'Returns: path, title, tags[], snippet, score (0-1), matchedBy[], links[], backlinks[], scores{semantic?, bm25?, fuzzy_title?}. null means no match for that type.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: {
          type: 'string',
          description:
            'Text search query. For multi-query fan-out (better recall), use queries[] instead or alongside this field.',
        },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Multi-query fan-out: pass 2–4 reformulations of the same question to improve recall. ' +
            'The server runs all queries in parallel and merges results via RRF fusion — a note that ranks highly in any one query floats to the top. ' +
            'Especially useful when the note may use different vocabulary (e.g. ["task management", "GTD productivity", "organizing todos"]). ' +
            'If query is also provided, it is prepended to this list. ' +
            'Reranking (rerank: true) is applied once after all results are merged, not per-query.',
        },
        path: {
          type: 'string',
          description:
            'Note path for semantic similarity search, e.g. "notes/pkm/zettelkasten.md". Always uses semantic embedding (title + content). Combine with related: true for graph traversal.',
        },
        mode: {
          type: 'string',
          enum: ['hybrid', 'semantic', 'fulltext', 'title'],
          description:
            'Search mode for text queries (default: hybrid). Ignored when using path. ' +
            'hybrid: combines BM25 + semantic + fuzzy title; ranks by content depth — how thoroughly a note discusses the topic. Use for almost all queries. A note whose alias matches the query is NOT automatically ranked first; content coverage determines rank. ' +
            'title: fuzzy title and exact alias match — use only when navigating to a specific named note (e.g. the definition page for a concept), not for topic exploration. ' +
            'semantic: pure vector similarity — use when exact wording is unpredictable. ' +
            'fulltext: BM25 keyword matching only — use for exact term lookup.',
        },
        scope: {
          description:
            'Limit search to subfolder(s). String or array. Prefix with "-" to exclude, e.g. ["-notes/dev/"]',
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
        },
        limit: {
          type: 'number',
          description:
            'Maximum results to return (default: 10). Keep at 10 or below for best signal-to-noise; results past position 10 frequently score below 0.35.',
        },
        threshold: {
          type: 'number',
          description:
            'Minimum score threshold 0..1 (default: 0). Use 0.2 to filter out low relevance results.',
        },
        tag: {
          description:
            'Filter by tag(s). String or array. Prefix with "-" to exclude. ' +
            'Include array = OR logic (note matches any of the tags). ' +
            'Exclude array = AND logic (note must not have any of them). ' +
            'E.g. ["note/basic/primary", "-category/cs"] returns primary notes outside cs.',
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
        },
        related: {
          type: 'boolean',
          description:
            'Graph traversal mode: find notes linked to/from the given path. Results include depth field (negative = backlink, positive = outgoing, 0 = source).',
        },
        depth: {
          type: 'number',
          description: 'Max traversal depth for related mode (default: 1)',
        },
        direction: {
          type: 'string',
          enum: ['outgoing', 'backlinks', 'both'],
          description:
            'Direction for related mode (default: both). "outgoing" = notes this note links to; "backlinks" = notes that link to this note.',
        },
        snippet_length: {
          type: 'number',
          description:
            'Max snippet length in characters (default: 300). ' +
            'Increase to 600-1000 for aggregator/index notes where more surrounding context is needed.',
        },
        rerank: {
          type: 'boolean',
          description:
            'Enable cross-encoder re-ranking for higher precision. Downloads ~32MB model on first use (cached). Recommended when result order matters. Only applies to hybrid mode (default). Default: false.',
        },
        expand: {
          type: 'boolean',
          description:
            'Automatic query expansion: generates variant reformulations of the query and merges results via RRF fusion for better recall. ' +
            'The original query receives 2x weight so it dominates ranking while variants contribute breadth. ' +
            'Only applies to single-query text searches (ignored when queries[] has multiple entries). Default: false.',
        },
        filter: {
          type: 'object',
          description: 'Filter by frontmatter fields. Keys are field names, values are exact matches.',
          additionalProperties: { type: 'string' },
        },
        after: {
          type: 'string',
          description: 'Only notes created after this date (YYYY-MM-DD)',
        },
        before: {
          type: 'string',
          description: 'Only notes created before this date (YYYY-MM-DD)',
        },
        intent: {
          type: 'string',
          description:
            'Disambiguation hint for overloaded query terms. Biases results toward the intended meaning. ' +
            'Example: query="performance" intent="web application load times" biases toward web perf, not athletic performance.',
        },
      },
    },
  },
  {
    name: 'reindex',
    description:
      'Reindex a specific file or the entire vault (incremental — only changed files)',
    inputSchema: {
      type: 'object' as const,
      properties: {
        path: {
          type: 'string',
          description: 'Relative path to a specific file. Omit to reindex the whole vault.',
        },
        force: {
          type: 'boolean',
          description: 'Force reindex even if files are unchanged',
        },
      },
    },
  },
  {
    name: 'status',
    description: 'Get indexing status and configuration',
    inputSchema: {
      type: 'object' as const,
      properties: {
        include_activity: {
          type: 'boolean',
          description: 'Include recent activity log in the response',
        },
      },
    },
  },
  {
    name: 'read',
    description:
      'Fetch one or more Obsidian notes by vault-relative path and return their full content with metadata. ' +
      'Use after search or related traversal to read the actual content of notes you found. ' +
      'Returns title, aliases, tags, content (full text), links (outgoing wikilinks), and backlinks. ' +
      'On path miss: returns found:false with top-3 fuzzy title suggestions — does not throw. ' +
      'Accepts a single path string or an array of paths for batch reading. ' +
      'Use snippet_length to cap content size when reading many notes at once. ' +
      'related:false skips link/backlink lookup (faster when you only need content).',
    inputSchema: {
      type: 'object' as const,
      required: ['paths'],
      properties: {
        paths: {
          description:
            'Vault-relative path(s) to read, e.g. "notes/foo.md" or ["notes/foo.md", "notes/bar.md"]. ' +
            'Accepts a single string or an array.',
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
        },
        snippet_length: {
          type: 'number',
          description:
            'Max characters of content returned per note (default: full content). ' +
            'Use to limit context window usage when reading multiple notes, e.g. 2000. ' +
            'Content is hard-truncated at this character count with no ellipsis.',
        },
        related: {
          type: 'boolean',
          description:
            'Include links[] and backlinks[] in the response (default: true). ' +
            'Set to false for faster reads when you only need the content.',
        },
      },
    },
  },
];

// ---------------------------------------------------------------------------
// MCP Server creation
// ---------------------------------------------------------------------------

/**
 * Create the MCP Server instance with all tools registered.
 * Separated from transport logic so both stdio and HTTP modes reuse the same server.
 */
function createMcpServer(contextLength: number, modelName: string, embeddingDim: number | null): Server {
  const server = new Server(
    { name: 'vault-search', version },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const a: Record<string, unknown> = args ?? {};

    try {
      if (name === 'search') {
        const notePath = a.path as string | undefined;
        const singleQuery = (a.query as string | undefined) ?? '';
        const extraQueriesRaw = a.queries;
        const extraQueries: string[] = Array.isArray(extraQueriesRaw)
          ? (extraQueriesRaw as string[])
          : [];
        const allQueries = [singleQuery, ...extraQueries].filter(Boolean);
        const inputStr = notePath ?? allQueries[0] ?? '';
        const results = await search(inputStr, {
          mode: a.mode as 'hybrid' | 'semantic' | 'fulltext' | 'title' | undefined,
          scope: parseArrayParam(a.scope),
          limit: a.limit as number | undefined,
          threshold: a.threshold as number | undefined,
          tag: parseArrayParam(a.tag),
          related: a.related as boolean | undefined,
          depth: a.depth as number | undefined,
          direction: a.direction as 'outgoing' | 'backlinks' | 'both' | undefined,
          snippetLength: a.snippet_length as number | undefined,
          rerank: a.rerank as boolean | undefined,
          notePath,
          queries: allQueries.length > 1 ? allQueries : undefined,
          expand: a.expand as boolean | undefined,
          filter: a.filter as Record<string, string> | undefined,
          after: a.after as string | undefined,
          before: a.before as string | undefined,
          intent: a.intent as string | undefined,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ results }, null, 2) }],
        };
      }

      if (name === 'reindex') {
        const result = await handleReindex(a, contextLength, modelName, embeddingDim);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      }

      if (name === 'status') {
        const output = getStatusData(contextLength);
        if (a.include_activity) {
          const stats = getStats();
          output.recent_activity = stats.recentActivity;
        }
        const statusText =
          JSON.stringify(output, null, 2) +
          ((output.failed as number) > 0
            ? `\n⚠️  ${output.failed} chunk(s) have no embeddings (text search still works)`
            : '');
        return {
          content: [{ type: 'text', text: statusText }],
        };
      }

      if (name === 'read') {
        const rawPaths = parseArrayParam(a.paths);
        const pathsArray: string[] = Array.isArray(rawPaths)
          ? rawPaths
          : rawPaths
            ? [rawPaths]
            : [];
        const results = readNotes(pathsArray, {
          snippetLength: a.snippet_length as number | undefined,
          related: a.related !== false,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ results }, null, 2) }],
        };
      }

      return {
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        isError: true,
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: `Error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  });

  return server;
}

// ---------------------------------------------------------------------------
// Dual-transport entry point
// ---------------------------------------------------------------------------

/**
 * Start the MCP server with the specified transport mode.
 *
 * - `stdio`: Standard MCP stdio transport (for Claude Desktop, Cursor, etc.)
 * - `http`: Express server with SSE transport + health/status endpoints (for Docker/remote)
 *
 * @param mode - Transport mode: 'stdio' or 'http'
 * @param port - HTTP port (default: 11236, ignored in stdio mode)
 */
export async function startMcpServer(mode: 'stdio' | 'http', port?: number): Promise<void> {
  // Phase 0: Load configuration
  initConfig();

  // Phase 1: Initialize application via lifecycle module
  initCore();
  const embeddingAvailable = await initEmbedding();

  // Resolve model name and embedding dimension for reindex handler
  const modelName = getConfig().embedding.model;
  const storedModel = getStoredModel();
  if (storedModel && storedModel !== modelName) {
    log('warn', 'server', `embedding model mismatch: DB has "${storedModel}", current env has "${modelName}". Semantic search may be degraded. Run reindex to rebuild vectors.`);
  }

  const embeddingDim = getStoredEmbeddingDim();
  const contextLength = await getContextLength();

  // Phase 2: Create MCP server with tools
  const mcpServer = createMcpServer(contextLength, modelName, embeddingDim);

  // Phase 3: Connect transport
  if (mode === 'stdio') {
    const transport = new StdioServerTransport();
    await mcpServer.connect(transport);
  } else {
    const httpApp = express();
    const effectivePort = port ?? 11236;

    // SSE transport — one transport per connection
    const transports = new Map<string, SSEServerTransport>();

    httpApp.get('/sse', async (req, res) => {
      const transport = new SSEServerTransport('/message', res);
      transports.set(transport.sessionId, transport);

      transport.onclose = () => {
        transports.delete(transport.sessionId);
      };

      // Each SSE connection gets its own MCP Server instance because the
      // MCP SDK's Server class binds 1:1 with a transport — calling
      // server.connect(transport) a second time throws.  This is an SDK
      // limitation, not a workaround; createMcpServer() is lightweight
      // (no DB/network) so per-session instances are fine.
      const sessionServer = createMcpServer(contextLength, modelName, embeddingDim);
      await sessionServer.connect(transport);
    });

    httpApp.post('/message', async (req, res) => {
      const sessionId = req.query.sessionId as string;
      const transport = transports.get(sessionId);
      if (!transport) {
        res.status(400).json({ error: 'Invalid or missing sessionId' });
        return;
      }
      await transport.handlePostMessage(req, res);
    });

    // Health endpoint
    httpApp.get('/healthz', (_req, res) => {
      res.send('ok');
    });

    // Status endpoint (JSON)
    httpApp.get('/status', (_req, res) => {
      try {
        const data = getStatusData(contextLength);
        res.json(data);
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    // ── REST API routes (alongside MCP/SSE transport) ──────────────────
    httpApp.use(express.json());

    httpApp.post('/api/search', async (req, res) => {
      try {
        const a = req.body as Record<string, unknown>;
        const singleQuery = (a.query as string | undefined) ?? '';
        const extraQueriesRaw = a.queries;
        const extraQueries: string[] = Array.isArray(extraQueriesRaw)
          ? (extraQueriesRaw as string[])
          : [];
        const allQueries = [singleQuery, ...extraQueries].filter(Boolean);
        const inputStr = (a.path as string | undefined) ?? allQueries[0] ?? '';
        const results = await search(inputStr, {
          mode: a.mode as 'hybrid' | 'semantic' | 'fulltext' | 'title' | undefined,
          scope: parseArrayParam(a.scope),
          limit: a.limit as number | undefined,
          threshold: a.threshold as number | undefined,
          tag: parseArrayParam(a.tag),
          related: a.related as boolean | undefined,
          depth: a.depth as number | undefined,
          direction: a.direction as 'outgoing' | 'backlinks' | 'both' | undefined,
          snippetLength: a.snippet_length as number | undefined,
          rerank: a.rerank as boolean | undefined,
          notePath: a.path as string | undefined,
          queries: allQueries.length > 1 ? allQueries : undefined,
          expand: a.expand as boolean | undefined,
          filter: a.filter as Record<string, string> | undefined,
          after: a.after as string | undefined,
          before: a.before as string | undefined,
          intent: a.intent as string | undefined,
        });
        res.json({ results });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    httpApp.post('/api/read', (req, res) => {
      try {
        const a = req.body as Record<string, unknown>;
        const rawPaths = parseArrayParam(a.paths);
        const pathsArray: string[] = Array.isArray(rawPaths)
          ? rawPaths
          : rawPaths
            ? [rawPaths]
            : [];
        if (pathsArray.length === 0) {
          res.status(400).json({ error: 'paths is required (string or array)' });
          return;
        }
        const results = readNotes(pathsArray, {
          snippetLength: a.snippet_length as number | undefined,
          related: a.related !== false,
        });
        res.json({ results });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    httpApp.get('/api/status', (_req, res) => {
      try {
        const data = getStatusData(contextLength);
        res.json(data);
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    httpApp.listen(effectivePort, () => {
      log('info', 'server', `HTTP server listening on port ${effectivePort}`);
      log('info', 'server', `SSE endpoint: http://localhost:${effectivePort}/sse`);
      log('info', 'server', `Health check: http://localhost:${effectivePort}/healthz`);
      log('info', 'server', `Status: http://localhost:${effectivePort}/status`);
      log('info', 'server', `REST API: http://localhost:${effectivePort}/api/{search,read,status}`);
    });
  }

  // Phase 4: Start background services (indexing, watcher, retry timer)
  const app = await startServices(embeddingAvailable);

  // Phase 5: Graceful shutdown
  const shutdown = async () => {
    log('info', 'server', 'shutting down...');
    await stopServices(app);
    await mcpServer.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}
