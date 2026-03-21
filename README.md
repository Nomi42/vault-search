# vault-search-mcp

Container-native hybrid search MCP server for Obsidian vaults. Combines BM25 keyword matching, fuzzy title search, and vector semantic search with Reciprocal Rank Fusion (RRF) into a single ranked result set. Features rate-limited embeddings (token bucket + adaptive backoff), multi-model support, full CLI, dual MCP transport (stdio for Claude Desktop/Cursor, HTTP/SSE for Docker), and smart chunking strategies. Works with any OpenAI-compatible embedding API — OpenAI, LiteLLM, Ollama, OpenRouter.

---

## Features

- **Hybrid search with RRF fusion** — BM25 + fuzzy title + vector semantic search merged via Reciprocal Rank Fusion
- **Rate-limited embeddings** — token bucket rate limiter with adaptive backoff; never hammers the embedding API
- **Multi-model embedding support** — switch models at any time; per-model vector tables in a single SQLite DB
- **Container-native** — Dockerfile with multi-stage build, Docker health endpoint (`/healthz`), and JSON status endpoint (`/status`)
- **Full CLI** — search, read, reindex, status, embedding management, model management, config inspection
- **Dual MCP transport** — stdio for local clients (Claude Desktop, Cursor), HTTP/SSE for remote/Docker deployments
- **Smart chunking** — auto mode selects whole-doc or heading-based chunking per note; sliding window fallback
- **Frontmatter injection** — configurable frontmatter fields prepended to each chunk for richer embeddings
- **Query embedding cache** — repeated queries skip the embedding API entirely
- **Failed chunk retry** — `embeddings retry` command and automatic background retry on startup
- **Portable SQLite database** — single `.vault-search.db` file, stores inside the vault or at a custom path
- **Knowledge graph traversal** — `--related` mode walks outgoing links and backlinks up to configurable depth
- **Cross-encoder re-ranking** — optional `--rerank` flag downloads a ~32MB ONNX model for higher precision
- **Multi-query fan-out** — pass multiple query reformulations for better recall via RRF merge

---

## Quick Start

### Option 1 — CLI (global install)

```bash
npm install -g vault-search-mcp

# Set your vault path and run a search
VAULT_PATH=~/vault vault-search search "topic"

# First-time: build the index
VAULT_PATH=~/vault OPENAI_API_KEY=sk-... vault-search reindex
```

### Option 2 — MCP stdio (Claude Desktop, Cursor)

Add to your MCP client config (`claude_desktop_config.json` or similar):

```json
{
  "mcpServers": {
    "vault-search": {
      "command": "npx",
      "args": ["-y", "vault-search-mcp", "mcp"],
      "env": {
        "VAULT_PATH": "/Users/you/vault",
        "OPENAI_API_KEY": "sk-...",
        "OPENAI_EMBEDDING_MODEL": "text-embedding-3-small"
      }
    }
  }
}
```

### Option 3 — Docker

```bash
# Copy and edit the env file
cp .env.example .env   # or create .env — see Configuration section below

# Start the server (port 11236, HTTP/SSE transport)
docker compose up -d

# Verify
curl http://localhost:11236/healthz
curl http://localhost:11236/status
```

---

## CLI Reference

The binary is `vault-search` (or `vault-search-mcp` — both are identical).

Global flag: `--db <path>` overrides the auto-discovered `.vault-search.db` location. Without it, the CLI walks up from `$CWD` looking for `.vault-search.db`, then for `.obsidian/`, then falls back to `VAULT_PATH`.

### `search`

The default command. Searches the vault using hybrid BM25 + fuzzy title + vector semantic search.

```bash
vault-search search "topic"
vault-search search "topic" --mode semantic
vault-search search "query one" "query two" "query three"   # multi-query fan-out
vault-search search "topic" --scope "Sources/Reddit/"
vault-search search "topic" --scope "-notes/archive/"       # exclude folder
vault-search search "topic" --tag "selfhosted"
vault-search search "topic" --tag "-category/cs"            # exclude tag
vault-search search "topic" --limit 20 --threshold 0.2
vault-search search "topic" --json
vault-search search "topic" --extended                      # show tags/aliases column
vault-search search "topic" --rerank                        # cross-encoder re-rank
vault-search search "topic" --open                          # open results in Obsidian
vault-search search --path "notes/foo.md"                   # find similar notes
vault-search search --path "notes/foo.md" --related         # graph traversal
vault-search search --path "notes/foo.md" --related --depth 2 --direction outgoing
```

**Options:**

| Flag | Default | Description |
|------|---------|-------------|
| `--mode <mode>` | `hybrid` | `hybrid`, `semantic`, `fulltext`, or `title` |
| `--path <path>` | — | Note path for semantic similarity; combines with `--related` for graph traversal |
| `--scope <folder>` | — | Limit to subfolder. Repeatable. Prefix with `-` to exclude. |
| `--limit <n>` | `10` | Maximum results |
| `--threshold <n>` | `0` | Minimum score 0..1; use `0.2` to filter low-relevance results |
| `--tag <tag>` | — | Filter by tag. Repeatable. Prefix with `-` to exclude. |
| `--related` | off | Graph traversal mode (requires `--path`) |
| `--depth <n>` | `1` | Max traversal depth for `--related` mode |
| `--direction` | `both` | `outgoing`, `backlinks`, or `both` |
| `--snippet-length <n>` | `300` | Max snippet characters per result |
| `--rerank` | off | Cross-encoder re-ranking (~32MB ONNX model, downloaded once) |
| `--json` | off | Output as JSON |
| `--open` | off | Open results in Obsidian |
| `--extended` | off | Show tags and aliases column |

### `read`

Read one or more notes by vault-relative path. Returns full content with frontmatter metadata, outgoing links, and backlinks.

```bash
vault-search read "notes/pkm/zettelkasten.md"
vault-search read "notes/foo.md" "notes/bar.md"    # batch read
vault-search read "notes/foo.md" --json
vault-search read "notes/foo.md" --snippet-length 2000
vault-search read "notes/foo.md" --no-related      # skip link/backlink lookup
```

If a path is not found, the command returns fuzzy title suggestions instead of erroring.

### `status`

Show indexing status, configuration, and database statistics.

```bash
vault-search status
vault-search status --recent       # include recent activity log
vault-search status --watch        # live refresh every 2s
vault-search status --json
```

Output includes: vault path, total notes, indexed count, pending, chunks, links, last indexed time, DB size, embedding model, embedding dimension, context length, version.

### `reindex`

Build or rebuild the search index. Incremental by default — only changed files are re-indexed.

```bash
vault-search reindex               # incremental reindex
vault-search reindex --force       # wipe database and rebuild from scratch
vault-search reindex "notes/foo.md"          # reindex a single file
vault-search reindex "notes/foo.md" --force  # force-reindex a single file
vault-search reindex --json
```

On first run (no DB file exists), `reindex` automatically performs a full rebuild.

### `embeddings status`

Show embedding completion statistics (total chunks, completed, pending, failed).

```bash
vault-search embeddings status
vault-search embeddings status --json
```

### `embeddings retry`

Retry failed embedding chunks. Default retries up to 50 failed chunks.

```bash
vault-search embeddings retry
vault-search embeddings retry --all    # retry all failed chunks
vault-search embeddings retry --json
```

### `models list`

List all registered embedding models in the database.

```bash
vault-search models list
vault-search models list --json
```

### `models gc`

Garbage-collect orphaned model vector tables (leftover from previous model switches).

```bash
vault-search models gc
vault-search models gc --json
```

### `config`

Print the effective configuration resolved from environment variables and database defaults.

```bash
vault-search config
vault-search config --json
```

### `serve`

Start the MCP server with HTTP/SSE transport (default port 11236). This is the Docker entrypoint.

```bash
vault-search serve
vault-search serve --port 8080
```

HTTP endpoints:
- `GET /sse` — SSE transport for MCP clients
- `POST /message?sessionId=<id>` — MCP message endpoint
- `GET /healthz` — health check (returns `ok`)
- `GET /status` — JSON indexing status

### `mcp`

Start the MCP server with stdio transport. Use this for Claude Desktop, Cursor, and other local MCP clients.

```bash
vault-search mcp
```

---

## MCP Tools Reference

When connected via MCP (stdio or HTTP/SSE), four tools are exposed.

### `search`

Search the Obsidian vault using hybrid BM25 + fuzzy + vector semantic search.

| Parameter | Type | Description |
|-----------|------|-------------|
| `query` | string | Text search query |
| `queries` | string[] | Multi-query fan-out: 2–4 reformulations merged via RRF |
| `path` | string | Note path for semantic similarity search |
| `mode` | enum | `hybrid` (default), `semantic`, `fulltext`, `title` |
| `scope` | string \| string[] | Limit to folder(s). Prefix with `-` to exclude. |
| `limit` | number | Max results (default: 10) |
| `threshold` | number | Min score 0..1 (default: 0) |
| `tag` | string \| string[] | Tag filter. Prefix with `-` to exclude. |
| `related` | boolean | Graph traversal mode (requires `path`) |
| `depth` | number | Traversal depth for `related` mode (default: 1) |
| `direction` | enum | `outgoing`, `backlinks`, `both` (default: `both`) |
| `snippet_length` | number | Max snippet characters (default: 300) |
| `rerank` | boolean | Cross-encoder re-ranking (default: false) |

Returns: `{ results: [ { path, title, tags, snippet, score, matchedBy, links, backlinks, scores, rank } ] }`

Score guide: 0.8–1.0 highly relevant, 0.5–0.8 moderately relevant, 0.2–0.5 somewhat relevant, below 0.2 low relevance.

### `read`

Fetch one or more notes by vault-relative path with full content and metadata.

| Parameter | Type | Description |
|-----------|------|-------------|
| `paths` | string \| string[] | Vault-relative path(s) to read (required) |
| `snippet_length` | number | Cap content length per note in characters |
| `related` | boolean | Include links and backlinks (default: true) |

Returns: `{ results: [ { path, found, title, aliases, tags, content, links, backlinks } ] }`. On path miss, `found: false` with fuzzy title suggestions — does not throw.

### `reindex`

Reindex a specific file or the entire vault.

| Parameter | Type | Description |
|-----------|------|-------------|
| `path` | string | Vault-relative file path. Omit to reindex the whole vault. |
| `force` | boolean | Force reindex even if files are unchanged |

Returns: `{ indexed, skipped, errors }`

### `status`

Get indexing status and configuration.

| Parameter | Type | Description |
|-----------|------|-------------|
| `include_activity` | boolean | Include recent activity log |

Returns JSON with: total, indexed, pending, chunks, links, last_indexed, db_size_mb, model, embedding_dim, context_length, version, ignore_patterns, failed_chunks.

---

## Configuration Reference

All configuration is via environment variables. Settings are also persisted to the database and reloaded automatically when the CLI auto-discovers `.vault-search.db`.

| Variable | Default | Description |
|----------|---------|-------------|
| `VAULT_PATH` | **required** | Absolute path to your Obsidian vault directory |
| `DB_PATH` | `$VAULT_PATH/.vault-search.db` | Path to the SQLite database file |
| `OPENAI_API_KEY` | — | API key for the embedding provider |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Base URL for the embedding API (supports LiteLLM, Ollama, OpenRouter) |
| `OPENAI_EMBEDDING_MODEL` | `text-embedding-3-small` | Embedding model name |
| `EMBEDDING_RPM` | `60` | Embedding requests per minute (token bucket rate limiter) |
| `EMBEDDING_RETRY_INTERVAL` | `30` | Seconds between automatic background retry of failed chunks |
| `CHUNKING_MODE` | `auto` | Chunking strategy: `auto`, `whole-doc`, `heading`, `sliding` |
| `CHUNK_WHOLE_DOC_THRESHOLD` | `800` | Notes shorter than this (in estimated tokens) are indexed as a single chunk |
| `CHUNK_FRONTMATTER_FIELDS` | `sub,tags,keywords` | Frontmatter fields prepended to each chunk to enrich embeddings |
| `OBSIDIAN_IGNORE_PATTERNS` | `.obsidian/**,templates/**,*.canvas` | Comma-separated glob patterns to exclude from indexing |
| `RERANKER_MODEL` | `onnx-community/bge-reranker-v2-m3-ONNX` | Hugging Face ONNX model for cross-encoder re-ranking |

---

## Docker Deployment

### Dockerfile

The Dockerfile uses a two-stage build. The builder stage compiles TypeScript; the production image runs on `node:22-slim` with only production dependencies. `curl` is installed for the Docker health check.

```dockerfile
HEALTHCHECK --interval=30s --timeout=10s --retries=3 --start-period=60s \
  CMD curl -sf http://localhost:11236/healthz || exit 1
```

The container starts in HTTP/SSE mode on port 11236 by default.

### docker-compose.yml

The included `docker-compose.yml` uses `network_mode: host` so the container can reach embedding APIs running on the host (e.g., LiteLLM on localhost):

```yaml
services:
  vault-search:
    build: .
    container_name: vault-search
    network_mode: host
    volumes:
      - /path/to/your/vault:/vault:ro
      - vault-search-data:/data
    env_file: .env
    restart: unless-stopped

volumes:
  vault-search-data:
```

### Environment File

Create a `.env` file next to `docker-compose.yml`:

```env
VAULT_PATH=/vault
DB_PATH=/data/.vault-search.db
OPENAI_API_KEY=sk-...
OPENAI_BASE_URL=http://localhost:4000/v1   # e.g., LiteLLM gateway
OPENAI_EMBEDDING_MODEL=text-embedding-3-small
EMBEDDING_RPM=60
OBSIDIAN_IGNORE_PATTERNS=.obsidian/**,templates/**,*.canvas
```

### First-time Index Build

After the container starts, trigger a full reindex:

```bash
docker exec vault-search node dist/src/cli.js reindex --force
```

Or from the host if the CLI is installed:

```bash
VAULT_PATH=/path/to/vault DB_PATH=/path/to/data/.vault-search.db vault-search reindex --force
```

### Health Check

```bash
curl http://localhost:11236/healthz   # → ok
curl http://localhost:11236/status    # → JSON stats
```

---

## Agent Integration Guide

### SKILL.md

A ready-made agent skill descriptor lives at `skills/vault-search/SKILL.md`. Copy it into your agent's skills directory to give it direct CLI access to the vault.

The skill covers the most common patterns:

```bash
# Search (most common)
vault-search search "topic" --json --limit 10

# Read a specific note
vault-search read "Sources/Reddit/selfhosted/post.md" --json

# Check index status
vault-search status --json

# Retry failed embeddings
vault-search embeddings retry
```

### CLI Patterns for Agents

Agents should use `--json` on all commands for machine-readable output.

```bash
# Hybrid search with JSON output
vault-search search "kubernetes homelab" --json --limit 10

# Multi-query fan-out for better recall
vault-search search "task management" "GTD productivity" "organizing todos" --json

# Scope to a folder
vault-search search "selfhosted vpn" --scope "Sources/Reddit/" --json

# Semantic similarity to a known note
vault-search search --path "notes/pkm/zettelkasten.md" --json

# Graph traversal: find notes linked to a note
vault-search search --path "notes/projects/homelab.md" --related --depth 2 --json

# Read full content after finding a note
vault-search read "notes/pkm/zettelkasten.md" --json

# Batch read multiple notes
vault-search read "notes/foo.md" "notes/bar.md" --json

# Check if index is healthy before searching
vault-search status --json | jq .pending
```

### MCP via HTTP/SSE

When the server runs in Docker, agents can connect via the SSE endpoint:

```
GET http://localhost:11236/sse     (SSE stream)
POST http://localhost:11236/message?sessionId=<id>
```

Any MCP client that supports HTTP/SSE transport can connect. The same four tools (`search`, `read`, `reindex`, `status`) are available over both transports.

---

## Architecture Overview

```
Entry Points
├── cli.ts          — Commander CLI, all subcommands, config discovery, output formatting
├── server.ts       — MCP server: tool definitions, dual-transport (stdio + HTTP/SSE)
├── lifecycle.ts    — Application lifecycle: DB init, embedding dim probe, background services
└── stdio-server.ts — Legacy JSON-over-stdin/stdout transport (Obsidian plugin IPC)

Core Library (src/core/)
├── config.ts       — All configuration; reads from env vars, lazy getters
├── db.ts           — SQLite schema, FTS5 tables, sqlite-vec tables, settings persistence
├── embedder.ts     — OpenAI-compatible embeddings, token bucket rate limiter, retry logic
├── rate-limiter.ts — Generic token bucket rate limiter with adaptive backoff
├── chunker.ts      — Smart chunking: auto/whole-doc/heading-based/sliding window
├── indexer.ts      — File indexer, watcher, background indexing queue, link extraction
├── searcher.ts     — Hybrid search engine: BM25 + fuzzy title + vector + RRF fusion
├── reranker.ts     — Cross-encoder re-ranking via Hugging Face ONNX model
└── ignore.ts       — Glob-based ignore pattern matching
```

The **lifecycle module** (`lifecycle.ts`) handles application startup in phases: open DB, probe embedding API for dimension, initialize vector tables, start background indexer, start file watcher, start retry timer. Both the CLI and MCP server use `createApp()` / `startServices()` / `stopServices()` from this module.

The **core library** has no dependency on CLI or transport layers — it is a pure search library. CLI and server are thin adapters over the core.

---

## Chunking Strategy

### Auto Mode (default)

In `auto` mode, the chunker decides per note:

- **Short notes** (estimated tokens ≤ `CHUNK_WHOLE_DOC_THRESHOLD`, default 800): indexed as a single whole-document chunk. No splitting — the full note becomes one embedding. Frontmatter fields are prepended for richer semantic representation.
- **Long notes**: split by heading boundaries. Each heading section becomes a chunk, prefixed with the full heading chain (e.g., `## Parent > ### Child`) for context continuity. Code fences are tracked to avoid treating `#` inside code blocks as headings.
- **Fallback**: sections that still exceed the model's context window are split with a sliding window (overlap: 64 tokens, min chunk length: 50 tokens).

### Heading-Based Mode

Force heading-based splitting regardless of note length: `CHUNKING_MODE=heading`.

### Whole-Doc Mode

Force every note to be a single chunk: `CHUNKING_MODE=whole-doc`. Useful for short-form vaults or when you want maximum context per embedding.

### Sliding Window Mode

Force sliding window splitting: `CHUNKING_MODE=sliding`. Splits by token count with overlap.

### Frontmatter Injection

Fields listed in `CHUNK_FRONTMATTER_FIELDS` (default: `sub,tags,keywords`) are extracted from the note's YAML frontmatter and prepended to each chunk before embedding. This means a note tagged `#selfhosted` will have that tag context in every chunk's embedding, improving retrieval for tag-based concepts.

---

## Embedding Model Notes

vault-search-mcp works with **any OpenAI-compatible embedding API** by setting `OPENAI_BASE_URL` and `OPENAI_EMBEDDING_MODEL`.

**OpenAI (default):**
```env
OPENAI_API_KEY=sk-...
OPENAI_EMBEDDING_MODEL=text-embedding-3-small
```

**LiteLLM gateway (e.g., pointing to Gemini, Cohere, etc.):**
```env
OPENAI_BASE_URL=http://localhost:4000/v1
OPENAI_API_KEY=<litellm-master-key>
OPENAI_EMBEDDING_MODEL=gemini-embedding-2
```

**Ollama (local):**
```env
OPENAI_BASE_URL=http://localhost:11434/v1
OPENAI_API_KEY=ollama
OPENAI_EMBEDDING_MODEL=nomic-embed-text
```

**OpenRouter:**
```env
OPENAI_BASE_URL=https://openrouter.ai/api/v1
OPENAI_API_KEY=sk-or-...
OPENAI_EMBEDDING_MODEL=openai/text-embedding-3-small
```

**Switching models:** vault-search-mcp stores a separate vector table per model in the same SQLite database. If you switch `OPENAI_EMBEDDING_MODEL`, the old vectors are preserved and a new table is created. Run `vault-search reindex --force` to rebuild vectors for the new model, then `vault-search models gc` to clean up orphaned tables.

**Rate limiting:** Set `EMBEDDING_RPM` to match your API tier. The token bucket rate limiter ensures requests stay within quota. On 429 errors, exponential backoff is applied automatically. Failed chunks are retried on the next startup and via `vault-search embeddings retry`.

---

## Acknowledgments

vault-search-mcp is built on the excellent foundation of
[obsidian-hybrid-search](https://github.com/flowing-abyss/obsidian-hybrid-search)
by [flowing-abyss](https://github.com/flowing-abyss). The hybrid search
architecture (BM25 + trigram fuzzy + vector embeddings with Reciprocal Rank
Fusion), SQLite + FTS5 + sqlite-vec storage design, and MCP tool interface
originate from that project. Thank you for the thoughtful engineering and
for releasing it under the MIT license.
