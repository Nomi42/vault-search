# CLAUDE.md — vault-search

## What This Is

Hybrid search engine for Obsidian vaults. Combines BM25 keyword matching, fuzzy title/alias search, and vector semantic search via Reciprocal Rank Fusion (RRF) into a single ranked result set. Forked from `flowing-abyss/obsidian-hybrid-search` (commit `0bfb085`), restructured and extended significantly.

**Repo:** github.com/mzazon/vault-search (public, MIT)
**Deployed:** intel-pc as Docker container on port 11236, SSE transport for MCP clients
**Primary user:** Michael Zazon's homelab — 5748 Obsidian notes including 5000+ AI-processed Reddit saves

## Architecture

```
Entry Points (thin wrappers)
  cli.ts ──── Commander CLI (search, read, status, reindex, embeddings, models, config, serve, mcp)
  server.ts ── MCP server (stdio or HTTP/SSE transport)
  Both use ── lifecycle.ts (staged init: initCore → initEmbedding → startServices)

Core Library (src/core/, transport-agnostic)
  config-loader.ts ── Layered config: CLI flags > VS_* env > ~/.vault-search/config.json > defaults
  config.ts ──────── Backward-compatible Proxy wrapping config-loader
  db.ts ────────────── SQLite schema, CRUD, vec_chunks, note_metadata JSON, getCandidateNotePaths
  embedder.ts ──────── ONNX in-process or API provider, global rate limiter, embedPendingChunks
  indexer.ts ─────── Phase 1 only — parse, chunk, upsert (NO embed calls)
  chunker.ts ──────── Auto/whole-doc/heading/sliding, frontmatter injection, adaptive threshold
  searcher.ts ──────── Pre-filter pipeline, RRF fusion, multi-mode search, query cache
  rate-limiter.ts ── Token bucket + adaptive backoff, singleton pattern
  reranker.ts ──────── Cross-encoder reranking (optional)
  ignore.ts ─────── Glob pattern matching for vault ignore
```

## Two-Phase Indexing (Critical Design Decision)

**Phase 1 (text, fast, no API):** `indexFile()` parses markdown, chunks, inserts notes+chunks with `embedding_status='pending'`. BM25+fuzzy search works immediately. ~30 seconds for 5748 notes.

**Phase 2 (embedding, background):** `embedPendingChunks()` queries pending chunks, embeds via ONNX or API, updates status to 'ok', inserts into `vec_chunks`. Runs in background, interruptible, resumable.

**Why this matters:** The upstream embedded inline during indexing. This caused 429 storms, stuck notes, and 97-minute indexing. Two-phase decoupling was the single biggest improvement.

## Config System

Resolution order (highest wins):
1. CLI flags (`--vault`, `--db`, `--filter`)
2. `VS_*` environment variables (`VS_VAULT_PATH`, `VS_EMBEDDING_PROVIDER`, etc.)
3. Config file (`~/.vault-search/config.json`)
4. Built-in defaults

Legacy `OPENAI_*` and `VAULT_PATH` env vars still work — `VS_*` takes precedence.

**Home directory:** `~/.vault-search/` holds config.json, data/vault-search.db, models/

## Embedding Providers

**ONNX (default, `provider: "onnx"`):** In-process via `@huggingface/transformers`. Default model: `nomic-ai/modernbert-embed-base` (768 dims, 8K context). Downloads to `~/.vault-search/models/`. No external service needed.

**API (`provider: "api"`):** Any OpenAI-compatible endpoint — Ollama, LiteLLM, OpenAI, Vertex AI. Set `VS_EMBEDDING_BASE_URL` and optionally `VS_EMBEDDING_API_KEY`.

### Embedding Performance Lessons Learned

- **ONNX in-process on i7-6700 with large vault:** Consumed 16.4GB RAM, caused severe swap thrashing (10GB swap), crawled at 0.5 chunks/sec. The model + Node.js heap + SQLite + all chunk text exceeded available memory.
- **Ollama on same machine:** 538MB total (model in dedicated process), 44 chunks/min, no swap. Much better for bulk embedding.
- **ONNX on M3 Pro (18GB):** Works fine — unified memory, no swap, ~10 chunks/min for whole-doc chunks (2-8K tokens each).
- **Recommendation for large vaults:** Use Ollama for initial bulk embedding, switch to ONNX for steady-state (10-20 notes/day via file watcher).
- **The research said 130-480 docs/sec** but that's for 128-256 token documents. Our whole-doc chunks are 2-8K tokens — dramatically slower per item.

## Database

- SQLite with WAL mode, better-sqlite3, FTS5 for BM25, sqlite-vec for vector search
- Single `vec_chunks` table (not per-model — simplified from v1)
- `note_metadata` JSON column for generic frontmatter filtering via `json_extract()`
- `notes.sub`, `notes.note_type`, `notes.created_date` — legacy columns, still populated
- DB path: `~/.vault-search/data/vault-search.db` (default) or `VS_DB_PATH`
- **DB is portable** — uses vault-relative paths, works on any machine with the same vault content
- Container bind-mounts host path (not Docker volume) so CLI can share the same DB

## Search Pipeline

```
Pre-filter (optional):
  --filter, --tag, --scope, --after, --before
  → getCandidateNotePaths() → Set<string> of matching paths

Search (parallel):
  BM25 (FTS5) → ranked by term frequency
  Fuzzy title (trigram FTS) → ranked by overlap
  Semantic (sqlite-vec) → ranked by cosine distance
  → filtered by candidatePaths if present

Merge:
  RRF fusion with weights: BM25=2.0, exact alias=2.0, semantic=1.0, partial fuzzy=0.5
  → optional cross-encoder reranking
  → final ranked results
```

## Generic --filter

Operates on frontmatter YAML fields. Config declares which fields to index:
```json
{ "filters": { "fields": ["sub", "type", "category", "status"] } }
```

Stored as JSON in `notes.note_metadata`. Queried via `json_extract(note_metadata, '$.key') = ?`.

CLI: `vault-search search "docker" --filter "sub=selfhosted" --filter "type=research"`
MCP: `search(query="docker", filter={"sub": "selfhosted"})`

## Key Files to Know

| File | Lines | What it does |
|------|-------|-------------|
| `src/core/db.ts` | ~800 | Schema, CRUD, vec table, stats, candidate filtering. The biggest file. |
| `src/core/embedder.ts` | ~580 | ONNX/API dispatch, rate limiter integration, embedPendingChunks, retryFailedChunks |
| `src/core/searcher.ts` | ~1200 | Search pipeline, RRF fusion, pre-filtering, caching. Complex but stable. |
| `src/core/indexer.ts` | ~620 | File scanning, frontmatter parsing, chunking, metadata extraction. Phase 1 only. |
| `src/cli.ts` | ~850 | Commander CLI, all subcommands, two-phase reindex display |
| `src/server.ts` | ~530 | MCP server, SSE/stdio transport, health/status endpoints |
| `src/lifecycle.ts` | ~90 | Staged init, background embedding orchestration |
| `src/core/config-loader.ts` | ~170 | Layered config resolution |
| `src/core/config.ts` | ~80 | Backward-compatible Proxy over config-loader |

## Known Issues / Tech Debt

**Open GitHub issues:**
- #9: Publish to npm + GitHub Actions CI

**Known bugs not yet filed:**
- `model: null` in status — `initEmbedding()` probes dimension but doesn't write model name to settings table. Fix: add `saveConfigMeta()` call after successful probe.
- Embedding truncation margin too narrow — 85% of `contextLength * 3.5 chars/token` still produces 400s from Ollama on some notes. The char-per-token estimate varies. Fix: lower to 70% or use actual tokenizer.
- `embedPendingChunks` progress uses `\r` carriage return — works in terminal but produces unreadable logs in `docker logs`. Should use `\n` for container environments.
- `discoverConfig()` in cli.ts is legacy auto-discovery that conflicts with the new config-loader. It's conditionally skipped when `VS_*` vars are set but should be fully replaced.

**Architecture debt:**
- Module-level singletons (db, rate limiter, config) — works but makes testing harder. Accepted trade-off per design decision.
- `src/core/searcher.ts` at 1200 lines is too large. Could split: search pipeline, RRF fusion, graph traversal, caching into separate files.
- The `stdio-server.ts` file is vestigial from upstream — the CLI's `serve --stdio` mode uses it but `mcp` command goes through `server.ts`. Could be consolidated.

## Testing

```bash
npx vitest run          # 74 tests across 7 files
npx tsc --noEmit        # type check
```

Tests use vitest. Config singleton must be reset between tests (`resetConfig()` from config.ts). Embedder tests mock `fetch` and the rate limiter singleton.

## Deployment (intel-pc)

- Ansible playbook: `~/home-infra/ansible/playbooks/obsidian-search.yml`
- Ansible files: `~/home-infra/ansible/files/vault-search/` (Dockerfile + docker-compose.yml)
- Runtime stack: `~/vault-search/` (synced from repo, built by Docker)
- DB: `~/vault-search/data/vault-search.db` (host path, bind-mounted)
- Models: `~/vault-search/models/` (host path, bind-mounted for ONNX cache)
- Container: `vault-search`, port 11236, `network_mode: host`
- Health: `curl http://localhost:11236/healthz`
- Status: `curl http://localhost:11236/status`

**Deploy command:**
```bash
cd ~/home-infra
ansible-playbook -i ansible/inventory/hosts.yml ansible/playbooks/obsidian-search.yml --limit linux_servers
```

**Rsync excludes (critical):** The playbook syncs source to runtime stack but MUST exclude `data/`, `models/`, `*.db*`, `.env`, `node_modules/`, `dist/`, `.git/` — these contain root-owned files from the container that rsync can't delete without sudo.

## MCP Integration

- **Deep-research plugin** (`~/repos/agent-skills/plugins/deep-research/`) uses vault-search as Phase 0 — vault search before web search
- `.mcp.json` entry: `{"vault-search": {"type": "sse", "url": "http://localhost:11236/sse"}}`
- MCP tools: `search`, `read`, `reindex`, `status`
- SSE transport requires per-session MCP Server instances (SDK limitation: 1:1 server-to-transport binding)
- **Critical fix applied:** `express.json()` middleware was consuming the request body stream before `SSEServerTransport.handlePostMessage` could read it. Removed from `/message` route.

## History

- **v1.0** (2026-03-21): Initial fork from obsidian-hybrid-search. 18-task implementation. Deployed with gemini-embedding-2 via Vertex AI. Hit 429 storms, 8 bugs filed.
- **v2.0** (2026-03-21): Two-phase indexing, global rate limiter, single model, structured filters, pre-filter pipeline. 12-task refactor. All 8 v1 issues resolved.
- **v2.1** (2026-03-21): Config file support, `VS_` env prefix, `~/.vault-search/` home directory, ONNX default provider, generic `--filter` on frontmatter. 11-task enhancement.
- **Specs:** `~/home-infra/docs/superpowers/specs/2026-03-21-vault-search-v2-design.md`
- **Plans:** `~/home-infra/docs/superpowers/plans/2026-03-21-vault-search-*.md` (v1, v2, v2.1)

## Rules

- **Ask before architectural decisions.** This project went through extensive brainstorming for v2/v2.1 — check the specs before proposing structural changes.
- **Two-phase indexing is sacred.** Never add embed() calls back into the indexer. Phase 1 must be fast and API-free.
- **Test after every change.** `npx tsc --noEmit && npx vitest run` before committing.
- **The DB is a cache.** It can always be rebuilt from the vault via `reindex --force`. Don't treat it as precious.
- **Commit frequently.** Small, logical commits with conventional commit messages.
