# Session Handoff: qmd-competitive-sprint

**Date:** 2026-03-31 to 2026-04-02
**Session ID:** 69ba260b
**Duration:** ~3 hours across multiple days
**Theme:** Competitive analysis against qmd, implement 5 features, testing, CLI defaults alignment

## Session Summary

Performed a deep competitive analysis of vault-search against tobi/qmd (17.4k GitHub stars), identified 5 improvement areas, implemented all 5 features in parallel worktrees, merged via PRs (#29-#33), ran comprehensive regression testing (20-query baseline, 8 feature tests), and aligned CLI defaults with qmd's approach. 6 commits pushed to main, adding ~1,300 lines of new code and tests. vault-search now has output formats, query expansion, intent disambiguation, collection context, SDK mode, explain flag, and smart default limits.

## Timeline (Sequential)

1. **Competitive research (2026-03-31):** User asked to compare vault-search against qmd (tobi/qmd). Dispatched parallel research agents — one explored the vault-search codebase, another deeply researched qmd via GitHub, HN, Reddit, blogs, and benchmarks. Produced comprehensive comparison covering architecture, search pipeline, features, community reception, and weaknesses.

2. **Competitive analysis delivered:** Identified vault-search's advantages (fast startup, file watching, REST API, cloud embeddings, Docker, portable DB, knowledge graph) and gaps (no query expansion, limited output formats, no intent parameter, no collection context, no SDK mode).

3. **GitHub issues created (#24-#28):** Created 5 well-scoped issues:
   - #24: Local LLM query expansion
   - #25: Additional output formats (--xml, --csv, --md, --files)
   - #26: Intent parameter for query disambiguation
   - #27: Collection context metadata for directories
   - #28: TypeScript SDK / library mode

4. **README "Why vault-search?" section added:** Comparison table against qmd and OmniSearch highlighting vault-search's advantages.

5. **Embedding model analysis:** Researched whether switching from nomic-ai/modernbert-embed-base (ONNX, 90MB) to embeddinggemma-300M (GGUF, 300MB) would be worthwhile. Conclusion: stick with nomic — ONNX is 2-5x faster on CPU, 3x lighter, sub-second cold start. EmbeddingGemma scores higher on MTEB but the resource cost doesn't justify it.

6. **Parallel implementation (2026-04-01):** Dispatched 5 agents in isolated git worktrees, all running simultaneously:
   - `feat/output-formats` — `src/formatters.ts` with XML/CSV/MD/files formatters, 16 tests
   - `feat/intent-parameter` — intent threaded through BM25, vector, reranker, 7 tests
   - `feat/query-expansion` — `src/core/search/expand.ts` with rule-based expansion, 15 tests
   - `feat/collection-context` — `path_contexts` DB table, CLI commands, config support
   - `feat/sdk-library` — `src/sdk.ts` + `src/index.ts`, package.json exports, 10 tests

7. **PRs created and merged sequentially (#29-#33):** Pushed all branches, created PRs, merged one by one with rebasing and conflict resolution (query-expansion had conflicts with intent-parameter in `searcher.ts` and `types.ts` — resolved by keeping both fields). All worktrees cleaned up after merge.

8. **Regression testing (2026-04-02):** Built `tests/regression/run-baseline.sh` script:
   - Captured 20-query baseline across diverse topics (docker, kubernetes, obsidian, wireguard, etc.)
   - 20/20 regression queries PASS — identical scores and rankings
   - 8/8 feature tests PASS (xml, csv, md, files, intent, expand, context, default behavior)
   - Verified DB schema migration (path_contexts table) applied without re-embedding
   - Confirmed intent parameter shifts results (top result changed for "performance" query)

9. **Documentation updated:** README.md updated with all new features, CLI reference, comparison table, SDK section, context command. SKILL.md updated with query enhancement, output formats, context management.

10. **CLI/defaults alignment with qmd (2026-04-02):** Researched qmd's CLI defaults in detail:
    - **Smart limits implemented:** 5 results for CLI text, 10 for JSON/structured (qmd does 5/20)
    - **`--explain` flag added:** Per-signal score breakdown with color-coded output (bm25, fuzzy, semantic, rrf)
    - **Decided NOT to default-on expand** (1.7x slower, no quality improvement with rule-based expansion)
    - **Decided NOT to default-on rerank** (61s on CPU — unacceptable as default)
    - Benchmarked: normal search 3.7s, expand 6.3s, rerank 61s on this machine

11. **Final commit and push:** `513a822` — smart defaults, explain flag, documentation, regression test script.

## Current System State

- **vault-search v2.1.0** on main branch, 6 new commits pushed
- **Docker container** running (6 days uptime, healthy) — uses the OLD code, needs rebuild to pick up new features
- **Database:** 6,837 notes, 9,431 chunks, all embedded, 0 pending at `~/.vault-search/data/vault-search.db` (138MB)
- **Embedding model:** nomic-ai/modernbert-embed-base (ONNX, 768-dim, 8192 context)
- **No config.json** exists at `~/.vault-search/config.json` — all config via env vars
- **Vault path:** `~/vault` (6,838 .md files)
- **101/102 unit tests pass** (1 pre-existing failure in rest-api.test.ts — nonsense query returns results instead of empty array)

## Decisions Made

- **Stick with nomic-ai/modernbert-embed-base over embeddinggemma-300M:** ONNX is 2-5x faster on CPU, 3x lighter (90MB vs 300MB), sub-second cold start. EmbeddingGemma has better MTEB scores but the resource tradeoff isn't worth it. Users wanting it can already use it via Ollama with zero code changes.

- **Rule-based query expansion (not LLM) for initial implementation:** Generates 2 variants by reordering content words and extracting key terms. Marked with TODO for future LLM upgrade. Avoids adding ~1GB model dependency.

- **Don't default-on --expand:** 1.7x slower (6.3s vs 3.7s) and rule-based expansion produces identical rankings — same docs, same order, just inflated scores. Will reconsider when LLM expansion is added.

- **Don't default-on --rerank:** 61s on CPU is unacceptable as a default. qmd gets away with it via GPU + persistent daemon keeping models in VRAM.

- **Smart limit split (5 CLI / 10 JSON):** Humans scan visually (5 is sufficient), agents process programmatically (10 gives more to work with). Compromise between qmd's 5/20 split and our previous flat 10.

- **Don't abandon vault-search for qmd:** Despite qmd's 17k stars, vault-search has significant operational advantages: fast startup, file watching, REST API, cloud embeddings, Docker support, portable DB, knowledge graph. The gap is search quality at the margins (query expansion + LLM reranking), not architecture.

## Known Issues & Discoveries

- **Pre-existing test failure:** `tests/rest-api.test.ts` — "returns 200 with empty results for nonsense query" fails because nonsense queries still match via BM25. Not a bug per se, but the test expectation is wrong.
- **Embedding status mismatch:** `embeddings status` CLI reports 80 completed, but raw DB shows 0 with `embedding_status='embedded'`. Vectors exist in vec table — the `embedding_status` column wasn't backfilled for chunks embedded before the column was added. Search works fine.
- **Docker container needs rebuild:** Running container is 6 days old, doesn't have any of the new features. Needs `docker compose build && docker compose up -d`.
- **Rule-based expand doesn't improve results:** Tested on real vault — same ranking order, just inflated scores. Effective query expansion requires an LLM model.
- **qmd has 266 open issues:** OOM on 56k+ chunks, CPU embedding crashes after 5min, M4 Pro reranker hang, broken Windows support. Their stability story is worse than ours.

## Pending Work

### Ready to Start (next session)
- **Rebuild Docker container** to pick up new features
- **Fix pre-existing rest-api.test.ts failure** — update test expectation
- **Publish to npm** as `@mzazon/vault-search` — package.json already has exports/types configured from SDK work

### Needs Discussion
- **LLM-based query expansion (issue #24 follow-up):** The rule-based expansion is a placeholder. Need to decide: use a small ONNX model? Download-on-demand GGUF? Or rely on the embedding model for synonym expansion?
- **qmd CLI comparison follow-on:** Deeper alignment on docid system (6-char hash per document for quick retrieval), collection-level scoping, and whether to support typed sub-queries (lex:/vec:/hyde: prefixes)

### Deferred (future sessions)
- **Benchmark suite** (like qmd's planned `qmd bench` — issue #472 on their side)
- **AST-aware chunking for code files** (qmd added this with tree-sitter for TS/JS/Python/Go/Rust)
- **HyDE support** (Hypothetical Document Embeddings — generate a hypothetical answer and embed it for vector search)

## Files Changed

### Created
- `src/formatters.ts` — XML, CSV, MD, files output formatters
- `src/core/search/expand.ts` — Rule-based query expansion
- `src/sdk.ts` — VaultSearch SDK / library mode
- `src/index.ts` — Package entry point re-exporting SDK
- `tests/formatters.test.ts` — 16 formatter unit tests
- `tests/intent.test.ts` — 7 intent parameter unit tests
- `tests/expand.test.ts` — 15 query expansion unit tests
- `tests/sdk.test.ts` — 10 SDK integration tests
- `tests/regression/run-baseline.sh` — 20-query regression test script
- `tests/regression/results/baseline.json` — Baseline search results
- `tests/regression/results/compare.json` — Comparison results
- `docs/sessions/2026-04-02-qmd-competitive-sprint-handoff.md` — This file

### Modified
- `src/cli.ts` — Added --format, --expand, --intent, --explain flags; smart limit defaults; context subcommand
- `src/core/search/types.ts` — Added intent and expand to SearchOptions
- `src/core/searcher.ts` — Threaded intent through pipeline, integrated expand with multi-query RRF
- `src/core/db.ts` — Added path_contexts table, CRUD operations, closeDb export
- `src/core/config-loader.ts` — Added contexts to config schema
- `src/core/indexer.ts` — Path context injection into chunks during indexing
- `src/lifecycle.ts` — Config contexts loaded into DB on startup
- `src/server.ts` — Added intent, expand params to MCP tool and REST API
- `package.json` — Added main, types, exports fields for SDK
- `tsconfig.json` — Added declaration: true
- `README.md` — Comparison table, new features, CLI reference, SDK section, context command
- `skills/vault-search/SKILL.md` — Query enhancement, output formats, context, default limits

## Context for Continuation

- **Regression test script:** `./tests/regression/run-baseline.sh {baseline|compare|features|all}` — run `compare` after any search pipeline changes to verify no regression
- **GitHub issues:** #24-#28 are all closed via PRs #29-#33
- **qmd research:** Not saved to file (was temporary), but key findings are captured in this handoff doc and the README comparison table
- **VS_DB_PATH is critical:** Always set `VS_DB_PATH=~/.vault-search/data/vault-search.db` when running CLI — without it, vault-search creates an empty DB at the default path
- **Memory entry may be needed:** Consider saving a memory about the qmd competitive landscape and the decision to stay with vault-search
