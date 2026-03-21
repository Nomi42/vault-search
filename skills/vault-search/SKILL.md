---
name: vault-search
description: Search and query the local Obsidian vault using hybrid search (BM25 + fuzzy + semantic). Use when you need prior knowledge from the vault, want to find saved Reddit posts, check research reports, or monitor the vault search index.
---

# Vault Search

Search your local Obsidian vault (5700+ notes including 5000+ AI-processed Reddit saves) using hybrid BM25 + fuzzy title + vector semantic search.

## Quick Reference

### Search (most common)
```bash
vault-search search "topic" --json --limit 10
```
Returns: JSON array of {score, path, snippet, title, tags, aliases, matchedBy, links, backlinks}

### Read a note
```bash
vault-search read "Sources/Reddit/selfhosted/post.md" --json
```
Returns: {path, found, title, aliases, tags, content, links, backlinks}

### Check status
```bash
vault-search status --json
```
Returns: {total, indexed, chunks, embedded, failed, pending, models, db_size_mb}

### Trigger embedding retry
```bash
vault-search embeddings retry
```

### Search modes
```bash
vault-search search "query" --mode hybrid    # default: BM25 + fuzzy + semantic
vault-search search "query" --mode semantic  # vector similarity only
vault-search search "query" --mode fulltext  # BM25 keyword only
vault-search search "query" --mode title     # fuzzy title + alias match
```

### Scope and filters
```bash
vault-search search "query" --scope "Sources/Reddit/"    # limit to folder
vault-search search "query" --tag "selfhosted"           # filter by tag
vault-search search "query" --limit 20                   # more results
```

## When to Use

- **Before web research** — check what the vault already knows
- **During research** — find related vault notes to cite or reference
- **For Reddit history** — search 5000+ saved posts by topic, subreddit, or keyword
- **For prior research** — find past research reports and decision logs
- **For context enrichment** — read full notes to get deeper context

## Output Format

Always use `--json` for machine-readable output when calling from scripts or agents.

Search results include:
- `score` (0-1): relevance score
- `path`: vault-relative path
- `snippet`: matching text excerpt
- `title`: note title
- `tags`: array of tags
- `aliases`: array of aliases
- `matchedBy`: which search methods matched (semantic, bm25, title)

## Error Handling

- **DB not found**: Set VAULT_PATH and DB_PATH environment variables
- **No results**: Try broader queries, different modes, or check vault-search status
- **Embedding API down**: Text search (BM25 + fuzzy) still works; semantic search degrades gracefully
