---
name: vault-search
description: Search and query the local Obsidian vault using hybrid search (BM25 + fuzzy + semantic). Use when you need prior knowledge from the vault, want to find saved Reddit posts, check research reports, or monitor the vault search index.
---

# Vault Search

Search your local Obsidian vault using hybrid BM25 + fuzzy title + vector semantic search with Reciprocal Rank Fusion.

## Quick Reference

### Search (most common)
```bash
vault-search search "topic" --json --limit 10
```
Returns: JSON array of {score, path, snippet, title, tags, aliases, matchedBy}

### Read a note
```bash
vault-search read "path/to/note.md" --json
```
Returns: {path, found, title, aliases, tags, content, links, backlinks}

### Check status
```bash
vault-search status --json
```

### Trigger embedding retry
```bash
vault-search embeddings retry
```

## Search Modes
```bash
vault-search search "query" --mode hybrid    # default: BM25 + fuzzy + semantic
vault-search search "query" --mode semantic  # vector similarity only
vault-search search "query" --mode fulltext  # BM25 keyword only
vault-search search "query" --mode title     # fuzzy title + alias match
```

## Filtering

### By frontmatter fields (configured in ~/.vault-search/config.json)
```bash
vault-search search "query" --filter "sub=selfhosted"
vault-search search "query" --filter "type=research" --filter "category=devops"
```

### By tag
```bash
vault-search search "query" --tag "networking"
```

### By folder scope
```bash
vault-search search "query" --scope "Sources/Reddit/"
vault-search search "query" --scope "-Archive/"       # exclude folder
```

### By date
```bash
vault-search search "query" --after 2025-01-01
vault-search search "query" --before 2026-01-01
```

### Combined
```bash
vault-search search "docker" --filter "sub=selfhosted" --tag networking --after 2025-06-01
```

## When to Use

- **Before web research** — check what the vault already knows
- **During research** — find related vault notes to cite or reference
- **For Reddit history** — search saved posts by topic, subreddit, or keyword
- **For prior research** — find past research reports and decision logs
- **For context enrichment** — read full notes to get deeper context

## Output Format

Always use `--json` for machine-readable output.

Search results include:
- `score` (0-1): relevance score
- `path`: vault-relative path
- `snippet`: matching text excerpt
- `title`: note title
- `tags`: array of tags
- `aliases`: array of aliases
- `matchedBy`: which search methods matched (semantic, bm25, title)

## Error Handling

- **DB not found**: Run `vault-search reindex --vault ~/vault` first
- **No results**: Try broader queries, different modes, or check `vault-search status`
- **Embedding unavailable**: Text search (BM25 + fuzzy) still works; semantic search degrades gracefully
