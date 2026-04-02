# vault-search

Hybrid search MCP server for Obsidian vaults. Combines BM25 keyword matching, fuzzy title search, and vector semantic search with Reciprocal Rank Fusion (RRF) into a single ranked result set. Embeddings run locally in-process via ONNX (no API key needed) or via any OpenAI-compatible API. Features layered config (`~/.vault-search/config.json`, `VS_` env vars, CLI flags), rate-limited embeddings, full CLI, dual MCP transport (stdio for Claude Desktop/Cursor, HTTP/SSE for Docker), and smart chunking strategies.

---

## Features

- **Hybrid search with RRF fusion** — BM25 + fuzzy title + vector semantic search merged via Reciprocal Rank Fusion
- **ONNX embeddings by default** — runs `nomic-ai/modernbert-embed-base` in-process via ONNX Runtime; no API key needed
- **API embedding support** — works with any OpenAI-compatible API: Ollama, LiteLLM, OpenAI, OpenRouter
- **Layered config system** — `~/.vault-search/config.json`, `VS_*` env vars, and CLI flags with full precedence control
- **Generic frontmatter filter** — `--filter key=value` filters by any indexed frontmatter field (configured via `VS_FILTER_FIELDS`)
- **Rate-limited embeddings** — token bucket rate limiter with adaptive backoff; never hammers the embedding API
- **Docker-ready** — Dockerfile with multi-stage build, health endpoint (`/healthz`), JSON status endpoint (`/status`)
- **Full CLI** — search, read, reindex, status, embedding management, config inspection
- **Dual MCP transport** — stdio for local clients (Claude Desktop, Cursor), HTTP/SSE for remote/Docker deployments
- **Smart chunking** — auto mode selects whole-doc or heading-based chunking per note; sliding window fallback
- **Frontmatter injection** — configurable frontmatter fields prepended to each chunk for richer embeddings
- **Query embedding cache** — repeated queries skip the embedding API entirely
- **Live file watcher** — automatically indexes new, modified, and deleted notes within ~30 seconds (server/MCP modes)
- **Failed chunk retry** — `embeddings retry` command and automatic background retry on startup
- **Portable SQLite database** — single `vault-search.db` file under `~/.vault-search/data/` or at a custom path
- **Knowledge graph traversal** — `--related` mode walks outgoing links and backlinks up to configurable depth
- **Cross-encoder re-ranking** — optional `--rerank` flag downloads a ~32MB ONNX model for higher precision
- **Automatic query expansion** — `--expand` generates variant reformulations with 2x weight on original via RRF
- **Intent disambiguation** — `--intent` biases results toward a specific meaning across the entire pipeline
- **Multiple output formats** — `--format json|xml|csv|md|files` for human and machine consumption
- **Score explain mode** — `--explain` shows per-signal breakdown (bm25, fuzzy, semantic, hybrid)
- **Collection context** — attach semantic descriptions to directories to improve search relevance
- **SDK / library mode** — `createVaultSearch()` TypeScript API for embedding in your own apps
- **Multi-query fan-out** — pass multiple query reformulations for better recall via RRF merge

---

## Why vault-search?

vault-search is designed for **operational simplicity** — fast, lightweight, and production-ready out of the box.

| | vault-search | qmd | OmniSearch |
|---|---|---|---|
| **Search** | Hybrid: BM25 + fuzzy title + vector, RRF fusion | BM25 + vector + LLM reranking | BM25 only |
| **Cold start** | **Sub-second** | ~16s (CLI) / ~10s (daemon) | Instant |
| **Model size** | ~90MB (ONNX) or 0 (API mode) | ~2GB (3 GGUF models) | None |
| **File watching** | **Built-in** — real-time via chokidar | None — manual `qmd update` | Obsidian only |
| **REST API** | **Yes** — `/api/search`, `/api/read`, `/api/status` | No (MCP only) | No |
| **Cloud embeddings** | **Yes** — OpenAI, Ollama, Cohere, Voyage, etc. | No — local GGUF only | No |
| **Docker** | **Yes** — multi-stage build, health checks, compose | No | No |
| **Cross-device sync** | **Portable SQLite** — sync the DB file | Must re-embed per machine | Obsidian Sync |
| **Knowledge graph** | **Yes** — wikilink/backlink traversal | No | No |
| **MCP server** | Yes (stdio + HTTP/SSE) | Yes (stdio + HTTP) | No |
| **Re-ranking** | Optional ONNX cross-encoder (~32MB) | Qwen3 0.6B (~640MB) | No |
| **GPU required** | No | Recommended | No |
| **Infrastructure** | Zero — single SQLite file | Zero — single SQLite file | Obsidian plugin |

**Key advantages over qmd:**
- **10x faster startup** — no 2GB model load; ONNX embeddings run in-process in milliseconds
- **Real-time indexing** — built-in file watcher keeps your index current automatically; qmd requires manual `update` commands
- **Cloud embedding flexibility** — use any OpenAI-compatible API (Ollama, LiteLLM, OpenAI, Cohere, Voyage, Gemini) or run fully local with ONNX; qmd only supports local GGUF models
- **Production deployment** — Docker with health checks, REST API endpoints, persistent volumes; qmd has no containerization story
- **Portable database** — sync your single SQLite file across devices; qmd indexes are machine-local and must be rebuilt
- **Knowledge graph** — traverse wikilinks and backlinks to discover related notes; qmd has no graph support
- **Lightweight** — ~90MB default model vs ~2GB; runs comfortably on low-resource machines and VPS instances where qmd crashes with OOM

---

## Quick Start

### Option 1 — CLI (from source)

```bash
git clone https://github.com/mzazon/vault-search.git
cd vault-search
npm install && npm run build

# Index your vault (no API key needed — runs ONNX embeddings locally)
node dist/src/cli.js reindex --vault ~/vault    # indexes text (~30s), then embeds

# Search
node dist/src/cli.js search "docker networking"

# Optional: link globally for `vault-search` command
npm link
vault-search search "docker networking"
```

The first `reindex` downloads the default ONNX model (~90MB) to `~/.vault-search/models/` automatically.

> **npm registry:** Not yet published to npm. Install from source or use Docker.

### Option 2 — MCP stdio (Claude Desktop, Cursor)

Add to your MCP client config (`claude_desktop_config.json` or similar):

```json
{
  "mcpServers": {
    "vault-search": {
      "command": "node",
      "args": ["/path/to/vault-search/dist/src/cli.js", "mcp"],
      "env": {
        "VS_VAULT_PATH": "~/vault"
      }
    }
  }
}
```

No API key required with the default ONNX provider. For API-based embeddings, add `VS_EMBEDDING_PROVIDER=api`, `VS_EMBEDDING_BASE_URL`, and `VS_EMBEDDING_API_KEY`.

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

Global flags: `--vault <path>` overrides the vault path; `--db <path>` overrides the database path. Without them, the CLI walks up from `$CWD` looking for `.vault-search.db`, then for `.obsidian/`, then falls back to `VS_VAULT_PATH` / `VAULT_PATH`.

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
vault-search search "topic" --filter "sub=selfhosted"       # frontmatter field filter
vault-search search "topic" --filter "type=research" --filter "category=devops"  # repeatable
vault-search search "topic" --limit 20 --threshold 0.2
vault-search search "topic" --json
vault-search search "topic" --extended                      # show tags/aliases column
vault-search search "topic" --rerank                        # cross-encoder re-rank
vault-search search "topic" --expand                        # automatic query expansion (2 variants + original)
vault-search search "topic" --intent "web performance"      # disambiguate overloaded terms
vault-search search "topic" --format csv                    # output as CSV (also: xml, md, files)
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
| `--filter <key=value>` | — | Filter by frontmatter field. Repeatable. Fields must be configured in `VS_FILTER_FIELDS` or `filters.fields` in config. |
| `--limit <n>` | `5` (CLI) / `10` (JSON/structured) | Maximum results |
| `--threshold <n>` | `0` | Minimum score 0..1; use `0.2` to filter low-relevance results |
| `--tag <tag>` | — | Filter by tag. Repeatable. Prefix with `-` to exclude. |
| `--related` | off | Graph traversal mode (requires `--path`) |
| `--depth <n>` | `1` | Max traversal depth for `--related` mode |
| `--direction` | `both` | `outgoing`, `backlinks`, or `both` |
| `--snippet-length <n>` | `300` | Max snippet characters per result |
| `--rerank` | off | Cross-encoder re-ranking (~32MB ONNX model, downloaded once) |
| `--expand` | off | Automatic query expansion: generates 2 reformulations, merges via RRF with 2x weight on original |
| `--intent <string>` | — | Disambiguation hint threaded through BM25, vector, and reranker stages |
| `--format <fmt>` | — | Output format: `json`, `xml`, `csv`, `md`, or `files` (one path per line) |
| `--json` | off | Shorthand for `--format json` |
| `--explain` | off | Show per-signal score breakdown (bm25, fuzzy, semantic, hybrid) |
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
vault-search reindex --vault ~/vault    # index from scratch with explicit vault path
vault-search reindex               # incremental reindex (uses config/env for vault path)
vault-search reindex --force       # wipe database and rebuild from scratch
vault-search reindex "notes/foo.md"          # reindex a single file
vault-search reindex "notes/foo.md" --force  # force-reindex a single file
vault-search reindex --json
```

Reindex runs in two phases: **text indexing** (BM25 + chunking, ~30s for a large vault) completes first, then **embedding** runs in the background. Search is available immediately after text indexing. On first run (no DB file exists), `reindex` automatically performs a full rebuild.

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

### `config`

Print the effective configuration resolved from all sources (config file, env vars, CLI flags). Useful for debugging which values are active.

```bash
vault-search config
vault-search config --json
```

Output includes the full resolved config with the API key masked (`***`).

### `context`

Manage directory-level semantic context. Context descriptions are prepended to chunks during indexing, enriching embeddings with directory-level meaning.

```bash
vault-search context add "Sources/Reddit/" "Reddit posts and discussions from various subreddits"
vault-search context add "notes/projects/" "Personal project notes and architecture decisions"
vault-search context list
vault-search context list --json
vault-search context remove "Sources/Reddit/"
```

Contexts can also be set in `~/.vault-search/config.json`:

```json
{
  "contexts": {
    "Sources/Reddit/": "Reddit posts and discussions from various subreddits",
    "notes/projects/": "Personal project notes and architecture decisions"
  }
}
```

After adding or changing contexts, run `vault-search reindex` to update chunk embeddings.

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
| `filter` | object | Filter by frontmatter fields. Keys are field names, values are exact matches. E.g. `{"sub": "selfhosted", "type": "research"}` |
| `scope` | string \| string[] | Limit to folder(s). Prefix with `-` to exclude. |
| `limit` | number | Max results (default: 10) |
| `threshold` | number | Min score 0..1 (default: 0) |
| `tag` | string \| string[] | Tag filter. Prefix with `-` to exclude. |
| `related` | boolean | Graph traversal mode (requires `path`) |
| `depth` | number | Traversal depth for `related` mode (default: 1) |
| `direction` | enum | `outgoing`, `backlinks`, `both` (default: `both`) |
| `snippet_length` | number | Max snippet characters (default: 300) |
| `rerank` | boolean | Cross-encoder re-ranking (default: false) |
| `expand` | boolean | Automatic query expansion with 2 reformulations merged via RRF (default: false) |
| `intent` | string | Disambiguation hint threaded through BM25, vector, and reranker stages |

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

Configuration is resolved in layers, highest priority first:

1. **CLI flags** — `--vault`, `--db`, `--filter`, etc.
2. **`VS_*` environment variables** — preferred env var prefix
3. **`~/.vault-search/config.json`** — persistent config file
4. **Legacy environment variables** — `VAULT_PATH`, `OPENAI_*`, `EMBEDDING_*` (still supported)
5. **Defaults** — safe defaults, ONNX provider, hybrid search

### Home Directory

vault-search stores all state under `~/.vault-search/`:

```
~/.vault-search/
├── config.json          # optional config file
├── data/
│   └── vault-search.db  # SQLite database (default location)
└── models/              # ONNX model cache (downloaded automatically)
```

### Config File

Create `~/.vault-search/config.json` to set persistent defaults:

```json
{
  "vaultPath": "~/vault",
  "embedding": {
    "provider": "onnx",
    "model": "nomic-ai/modernbert-embed-base"
  },
  "search": {
    "defaultMode": "hybrid",
    "defaultLimit": 10
  },
  "filters": {
    "fields": ["sub", "type", "category"]
  },
  "ignorePatterns": [".obsidian/**", "templates/**", "*.canvas"]
}
```

For API-based embeddings:

```json
{
  "vaultPath": "~/vault",
  "embedding": {
    "provider": "api",
    "model": "nomic-embed-text",
    "baseUrl": "http://localhost:11434/v1",
    "rpm": 60
  }
}
```

### VS_ Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `VS_VAULT_PATH` | — | Absolute path to your Obsidian vault |
| `VS_DB_PATH` | `~/.vault-search/data/vault-search.db` | Path to the SQLite database |
| `VS_EMBEDDING_PROVIDER` | `onnx` | `onnx` (local in-process) or `api` (OpenAI-compatible HTTP) |
| `VS_MODEL` | `nomic-ai/modernbert-embed-base` | Embedding model name (ONNX model ID or API model name) |
| `VS_EMBEDDING_BASE_URL` | — | Base URL for API provider (e.g., `http://localhost:11434/v1`) |
| `VS_EMBEDDING_API_KEY` | — | API key for the embedding provider |
| `VS_RPM` | `0` | Embedding requests per minute (`0` = unlimited) |
| `VS_FILTER_FIELDS` | — | Comma-separated frontmatter fields to index for `--filter` (e.g., `sub,type,category`) |
| `VS_CHUNKING_MODE` | `auto` | Chunking strategy: `auto`, `whole-doc`, `heading`, `sliding` |
| `VS_IGNORE_PATTERNS` | `.obsidian/**,templates/**,*.canvas` | Comma-separated glob patterns to exclude from indexing |
| `VS_EMBEDDING_RETRY_INTERVAL` | `30` | Seconds between background retry of failed embedding chunks |

### Legacy Environment Variables

The following variables from earlier versions are still supported as fallbacks:

| Legacy Variable | Equivalent `VS_` Variable |
|----------------|--------------------------|
| `VAULT_PATH` | `VS_VAULT_PATH` |
| `DB_PATH` | `VS_DB_PATH` |
| `OPENAI_API_KEY` | `VS_EMBEDDING_API_KEY` |
| `OPENAI_BASE_URL` | `VS_EMBEDDING_BASE_URL` |
| `OPENAI_EMBEDDING_MODEL` | `VS_MODEL` |
| `EMBEDDING_RPM` | `VS_RPM` |
| `EMBEDDING_RETRY_INTERVAL` | `VS_EMBEDDING_RETRY_INTERVAL` |
| `CHUNKING_MODE` | `VS_CHUNKING_MODE` |
| `OBSIDIAN_IGNORE_PATTERNS` | `VS_IGNORE_PATTERNS` |

`VS_*` variables always take priority over legacy variables when both are set.

---

## Docker Deployment

### Dockerfile

The Dockerfile uses a two-stage build. The builder stage compiles TypeScript; the production image runs on `node:22-slim` with only production dependencies. `curl` is installed for the Docker health check.

```dockerfile
HEALTHCHECK --interval=30s --timeout=10s --retries=3 --start-period=60s \
  CMD curl -sf http://localhost:11236/healthz || exit 1
```

The container starts in HTTP/SSE mode on port 11236 by default.

> **Critical: Always set `VS_DB_PATH` in Docker.** Without it, the database defaults to `~/.vault-search/data/vault-search.db` inside the container — not your mounted volume. This means embeddings are lost on every container rebuild, triggering a full re-embed (hours with Ollama). Set `VS_DB_PATH` to point at your mounted data volume (e.g., `VS_DB_PATH=/data/vault-search.db`).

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

Create a `.env` file next to `docker-compose.yml` (use `VS_*` prefix):

```env
VS_VAULT_PATH=/vault
VS_DB_PATH=/data/vault-search.db
VS_EMBEDDING_PROVIDER=api
VS_EMBEDDING_BASE_URL=http://localhost:4000/v1   # e.g., LiteLLM gateway
VS_MODEL=nomic-embed-text
VS_EMBEDDING_API_KEY=sk-...
VS_RPM=60
VS_FILTER_FIELDS=sub,type,category
VS_IGNORE_PATTERNS=.obsidian/**,templates/**,*.canvas
```

For ONNX (no external API), omit `VS_EMBEDDING_PROVIDER` or set it to `onnx`. Note that the container must have enough CPU/memory to run inference (~500MB for the default model).

### First-time Index Build

After the container starts, trigger a full reindex:

```bash
docker exec vault-search node dist/src/cli.js reindex --force
```

Or from the host if the CLI is installed:

```bash
VS_VAULT_PATH=/path/to/vault VS_DB_PATH=/path/to/data/vault-search.db vault-search reindex --force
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
├── config-loader.ts — Layered config resolution: CLI flags > VS_ env > config file > defaults
├── config.ts        — Singleton wrapper around config-loader; backward-compatible proxy
├── db.ts            — SQLite schema, FTS5 tables, sqlite-vec tables, settings persistence
├── embedder.ts      — ONNX in-process + API embeddings, token bucket rate limiter, retry logic
├── rate-limiter.ts  — Generic token bucket rate limiter with adaptive backoff
├── chunker.ts       — Smart chunking: auto/whole-doc/heading-based/sliding window
├── indexer.ts       — File indexer, watcher, background indexing queue, link extraction
├── searcher.ts      — Hybrid search engine: BM25 + fuzzy title + vector + RRF fusion
├── reranker.ts      — Cross-encoder re-ranking via Hugging Face ONNX model
└── ignore.ts        — Glob-based ignore pattern matching
```

The **lifecycle module** (`lifecycle.ts`) handles application startup in phases: open DB, probe embedding API for dimension, initialize vector tables, start background indexer, start file watcher, start retry timer. Both the CLI and MCP server use `createApp()` / `startServices()` / `stopServices()` from this module.

The **core library** has no dependency on CLI or transport layers — it is a pure search library. CLI and server are thin adapters over the core.

---

## Live File Watching

When running in server mode (`vault-search serve` or `vault-search mcp`), the file watcher monitors your vault for changes in real time:

| Event | What happens | Search available |
|-------|-------------|-----------------|
| **New file** | Indexed within ~30s (debounced). Chunks created with `status=pending`. | BM25 + fuzzy: immediately. Semantic: after next embedding cycle (~30 min or on retry timer). |
| **Modified file** | Re-indexed. Old chunks + vectors deleted, new chunks created as pending. | BM25 + fuzzy: immediately with updated content. Semantic: after re-embedding. |
| **Deleted file** | Note, chunks, and vectors removed from DB. | Removed from all search results immediately. |
| **Renamed file** | Handled as delete + add. Old path removed, new path indexed fresh. | Seamless — content is re-embedded under the new path. |

The watcher uses `chokidar` with `inotify` on Linux. It works on read-only vault mounts (inotify is a read operation — it observes filesystem events without needing write access). Changes from Obsidian Sync, iCloud, or any external process are detected automatically.

**One-shot CLI commands** (`search`, `read`, `status`) do not start the watcher — they query the DB and exit. Use `vault-search reindex` to manually re-index when not running a persistent server.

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

### Default: ONNX (in-process, no API key)

By default vault-search runs embeddings locally using `@huggingface/transformers` with ONNX Runtime. No API key or external service needed.

**Default model:** `nomic-ai/modernbert-embed-base` (8192 token context, ~90MB int8 quantized)

Models are downloaded once to `~/.vault-search/models/` and cached for all future runs.

```env
VS_EMBEDDING_PROVIDER=onnx
VS_MODEL=nomic-ai/modernbert-embed-base   # or any HuggingFace ONNX-compatible model
```

Other ONNX-compatible models: `nomic-ai/nomic-embed-text-v1.5`, `Alibaba-NLP/gte-modernbert-base`, `ibm-granite/granite-embedding-125m-english`.

### Alternative: API (Ollama, OpenAI, LiteLLM)

Switch to API-based embeddings by setting `VS_EMBEDDING_PROVIDER=api` and a base URL:

**Ollama (local):**
```env
VS_EMBEDDING_PROVIDER=api
VS_EMBEDDING_BASE_URL=http://localhost:11434/v1
VS_EMBEDDING_API_KEY=ollama
VS_MODEL=nomic-embed-text
```

**LiteLLM gateway (e.g., Gemini, Cohere, etc.):**
```env
VS_EMBEDDING_PROVIDER=api
VS_EMBEDDING_BASE_URL=http://localhost:4000/v1
VS_EMBEDDING_API_KEY=<litellm-master-key>
VS_MODEL=gemini-embedding-2
```

**OpenAI:**
```env
VS_EMBEDDING_PROVIDER=api
VS_EMBEDDING_API_KEY=sk-...
VS_MODEL=text-embedding-3-small
```

**OpenRouter:**
```env
VS_EMBEDDING_PROVIDER=api
VS_EMBEDDING_BASE_URL=https://openrouter.ai/api/v1
VS_EMBEDDING_API_KEY=sk-or-...
VS_MODEL=openai/text-embedding-3-small
```

**Switching models:** vault-search stores a separate vector table per model in the same SQLite database. If you switch `VS_MODEL`, the old vectors are preserved and a new table is created. Run `vault-search reindex --force` to rebuild vectors for the new model.

**Rate limiting:** Set `VS_RPM` to match your API tier. The token bucket rate limiter ensures requests stay within quota. On 429 errors, exponential backoff is applied automatically. Failed chunks are retried on the next startup and via `vault-search embeddings retry`.

### Tip: Use Ollama for Initial Bulk Embedding

For large vaults (5000+ notes), the default ONNX in-process provider can be slow during initial indexing because the model competes with Node.js for CPU and memory. A faster approach:

1. **Use Ollama for the initial bulk embedding** — Ollama runs the model in a dedicated process with optimized memory management:
   ```bash
   # Start Ollama and pull the model
   docker run -d --name ollama -p 11434:11434 ollama/ollama
   docker exec ollama ollama pull nomic-embed-text

   # Configure vault-search to use Ollama
   VS_EMBEDDING_PROVIDER=api VS_EMBEDDING_BASE_URL=http://localhost:11434/v1 \
     VS_EMBEDDING_MODEL=nomic-embed-text vault-search reindex --vault ~/vault
   ```

2. **Switch to ONNX for steady-state** — once the initial embedding is done, switch back to ONNX for zero-dependency operation. Daily note changes (10-20 files) embed instantly in-process:
   ```bash
   # In config.json or env vars
   VS_EMBEDDING_PROVIDER=onnx
   ```

**Why this matters:** ONNX in-process loads the entire model into the Node.js heap. For the i7-6700 with 16GB RAM, this caused 16GB memory usage and heavy swap thrashing (0.5 chunks/sec). Ollama keeps the model in its own process (~540MB) while vault-search stays lean (~240MB), avoiding swap entirely and embedding at full CPU speed.

### Apple Silicon (M1/M2/M3)

vault-search works excellently on Apple Silicon:

- **ONNX Runtime** has CoreML/ANE optimized kernels — embeddings run on the Neural Engine, not just CPU
- **Unified memory** means no swap thrashing — the model + working set fits easily in 16-18GB
- **Initial bulk embedding** is ~10x faster than Intel i7 (estimate: 5-15 minutes for 7800 chunks vs 4+ hours)
- **Ollama on Apple Silicon** is even faster — uses Metal GPU acceleration for inference
- All native modules (`better-sqlite3`, `sqlite-vec`) compile cleanly with Xcode command line tools

```bash
# Install on macOS
xcode-select --install  # if needed
git clone https://github.com/mzazon/vault-search.git
cd vault-search && npm install && npm run build && npm link
vault-search reindex --vault ~/vault
```

---

## SDK / Library Mode

vault-search can be used as a TypeScript library in your own applications:

```typescript
import { createVaultSearch } from 'vault-search'

const vs = await createVaultSearch({ vaultPath: '~/vault' })

// Search
const results = await vs.search({ query: 'docker networking', limit: 10 })

// Read a note
const notes = await vs.read('notes/project.md')

// Check status
const status = await vs.status()

// Clean up
await vs.close()
```

See `src/sdk.ts` for the full `VaultSearch` interface and `SearchOptions` type.

---

## Acknowledgments

vault-search is built on the excellent foundation of
[obsidian-hybrid-search](https://github.com/flowing-abyss/obsidian-hybrid-search)
by [flowing-abyss](https://github.com/flowing-abyss). The hybrid search
architecture (BM25 + trigram fuzzy + vector embeddings with Reciprocal Rank
Fusion), SQLite + FTS5 + sqlite-vec storage design, and MCP tool interface
originate from that project. Thank you for the thoughtful engineering and
for releasing it under the MIT license.
