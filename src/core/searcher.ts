import path from 'node:path';
import { config } from './config.js';
import { getDb, getDbVersion, getLinksForPaths, getNoteByPath, getCandidateNotePaths } from './db.js';

// Re-export types for backward compatibility (other files import from './core/searcher.js')
export type { SearchOptions, SearchResult, ReadResult, NoteReadResult, NoteReadMiss } from './search/types.js';

import {
  type SearchOptions,
  type SearchResult,
  type ReadResult,
  type RawResult,
  parseAliases,
  applyScope,
  applyThreshold,
  applyTagFilter,
  matchesScopeFilter,
  matchesTagFilter,
  toSearchResult,
} from './search/types.js';
import { searchBm25 } from './search/bm25.js';
import { searchFuzzyTitle } from './search/fuzzy.js';
import { searchVector, embedQuery } from './search/vector.js';
import { rrfFusion } from './search/fusion.js';
import { expandQuery } from './search/expand.js';
import { searchRelated, getSnippetFallback } from './search/graph.js';
import { applyRerank } from './search/rerank.js';

// ─── LRU cache ───────────────────────────────────────────
// Avoids redundant searches when the same query is repeated (common in MCP usage).
// Path-based lookups are cached by path:mtime so stale entries auto-invalidate.

class LRUCache<V> {
  private map = new Map<string, V>();
  constructor(private maxSize: number) {}

  get(key: string): V | undefined {
    const val = this.map.get(key);
    if (val !== undefined) {
      this.map.delete(key);
      this.map.set(key, val);
    }
    return val;
  }

  set(key: string, val: V): void {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.maxSize) this.map.delete(this.map.keys().next().value!);
    this.map.set(key, val);
  }
}

const searchCache = new LRUCache<SearchResult[]>(20);

// In-process counter for test isolation: incremented by bumpIndexVersion() so that
// separate test suites sharing the same Node.js process don't get cross-suite cache hits.
let localVersion = 0;

/**
 * Increment the local (in-process) version so that subsequent searches bypass the
 * cache. Used by tests to avoid cross-suite cache pollution. In production code,
 * DB-level versioning (getDbVersion) handles cross-process invalidation automatically.
 */
export function bumpIndexVersion(): void {
  localVersion++;
}

function cacheKey(input: string, options: SearchOptions): string {
  const scopeStr = Array.isArray(options.scope) ? options.scope.join(',') : (options.scope ?? '');
  const tagStr = Array.isArray(options.tag) ? options.tag.join(',') : (options.tag ?? '');
  // Include reranker model so that changing RERANKER_MODEL invalidates the cache
  const rerankStr = options.rerank ? config.rerankerModel : '';
  const queriesStr = options.queries && options.queries.length > 1 ? options.queries.join('|') : '';
  // Two-component version:
  //   getDbVersion() — shared via SQLite settings; any process that modifies the DB
  //                    bumps it, invalidating caches in all other processes.
  //   localVersion   — in-process counter; bumpIndexVersion() for test-suite isolation.
  const filterStr = options.filter ? Object.entries(options.filter).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(',') : '';
  const intentStr = options.intent ?? '';
  const expandStr = options.expand ? '1' : '';
  return `v${getDbVersion()}_${localVersion}\0${input}\0${options.mode ?? ''}\0${scopeStr}\0${options.limit ?? ''}\0${options.threshold ?? ''}\0${tagStr}\0${options.snippetLength ?? ''}\0${options.notePath ?? ''}\0${rerankStr}\0${queriesStr}\0${options.sub ?? ''}\0${options.noteType ?? ''}\0${options.after ?? ''}\0${options.before ?? ''}\0${filterStr}\0${intentStr}\0${expandStr}`;
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- primary search entry-point; complexity is inherent in the multi-mode, multi-filter pipeline
export async function search(input: string, options: SearchOptions = {}): Promise<SearchResult[]> {
  // Cap query length to prevent slow FTS5 queries and embedding calls
  const MAX_QUERY_LENGTH = 500;
  const safeInput = input.length > MAX_QUERY_LENGTH ? input.slice(0, MAX_QUERY_LENGTH) : input;

  const mode = options.mode ?? 'hybrid';
  const limit = Math.max(1, options.limit ?? 10);
  const threshold = Math.max(0, options.threshold ?? 0.0);
  const snippetLength = options.snippetLength ?? 300;

  // Path-based lookup when --path is given explicitly, OR when related mode is
  // requested and the input looks like a note path (allows the shorthand
  // `search('note.md', { related: true })` used in tests and the MCP server).
  // We intentionally do NOT apply the heuristic for plain text queries: previously
  // `input.includes('/')` would silently redirect to searchSimilar and ignore --mode,
  // causing `ohs "some/path.md"` and `ohss "some/path.md"` to return identical results.
  const isPathLookup =
    options.notePath !== undefined ||
    (options.related === true && (input.includes('/') || input.endsWith('.md')));
  const resolvedPath = options.notePath ?? input;

  // Related mode: graph traversal, skip the normal search pipeline
  if (isPathLookup && options.related) {
    const maxDepth = options.depth ?? 1;
    const direction = options.direction ?? 'both';
    const scopeStr = Array.isArray(options.scope) ? options.scope.join(',') : (options.scope ?? '');
    const tagStr = Array.isArray(options.tag) ? options.tag.join(',') : (options.tag ?? '');
    const key = `related\0${resolvedPath}\0${maxDepth}\0${direction}\0${snippetLength}\0${scopeStr}\0${tagStr}`;
    const cached = searchCache.get(key);
    if (cached) return cached;
    let related = searchRelated(resolvedPath, maxDepth, direction, snippetLength);
    // Apply scope and tag filters (related bypasses the normal pipeline)
    if (options.scope) related = related.filter((r) => matchesScopeFilter(r.path, options.scope!));
    if (options.tag && (!Array.isArray(options.tag) || options.tag.length > 0)) {
      related = related.filter((r) => matchesTagFilter(r.tags, options.tag!));
    }
    // Expand short snippets up to snippetLength, then cap
    for (const r of related) {
      if (!r.snippet || r.snippet.length < snippetLength) {
        const fallback = getSnippetFallback(r.path, snippetLength);
        if (fallback.length > r.snippet.length) r.snippet = fallback;
      }
      if (r.snippet.length > snippetLength) r.snippet = r.snippet.slice(0, snippetLength);
    }
    related.forEach((r, i) => {
      r.rank = i + 1;
    });
    searchCache.set(key, related);
    return related;
  }

  // For path lookups, include mtime in cache key so stale entries auto-invalidate
  let key = cacheKey(resolvedPath, options);
  if (isPathLookup) {
    const note = getNoteByPath(resolvedPath.normalize('NFD'));
    if (note) key += `\0${note.mtime}`;
  }
  const cached = searchCache.get(key);
  if (cached) return cached;

  // Pre-filter: build candidate path set from structured metadata filters.
  // When non-null, scope/tag/sub/noteType/date filters are already applied in SQL,
  // so post-filter calls to applyScope/applyTagFilter can be skipped.
  const candidatePaths = getCandidateNotePaths(getDb(), {
    filter: options.filter,
    sub: options.sub,
    noteType: options.noteType,
    tag: options.tag,
    after: options.after,
    before: options.before,
    scope: options.scope,
  });

  let results: RawResult[];

  // Automatic query expansion: when --expand is set and the caller provided a single
  // query (not already multi-query), generate variant reformulations and merge via RRF
  // with the original query receiving 2x weight.
  const shouldExpand = options.expand && !isPathLookup && !(options.queries && options.queries.length > 1);
  const expandedQueries = shouldExpand ? expandQuery(safeInput) : null;
  // If expansion produced extra variants, route through multi-query fan-out
  const effectiveQueries = expandedQueries && expandedQueries.length > 1
    ? expandedQueries
    : (options.queries && options.queries.length > 1 ? options.queries : null);

  if (isPathLookup) {
    results = await searchSimilar(resolvedPath, limit);
  } else if (effectiveQueries && effectiveQueries.length > 1) {
    // Multi-query fan-out: run each query in parallel, merge via RRF, then rerank once.
    // Each sub-search uses a larger candidate pool so RRF has enough signal to rank correctly.
    const candidateLimit = Math.max(limit * 2, 20);
    const safeQueries = effectiveQueries.map((q) => q.length > MAX_QUERY_LENGTH ? q.slice(0, MAX_QUERY_LENGTH) : q);
    const perQueryResults = await Promise.all(
      safeQueries.map((q) => searchByQuery(q, mode, candidateLimit, snippetLength, false, candidatePaths, options.intent)),
    );
    // When query expansion is active, give the original query (first element) 2x weight
    // so that it dominates the fusion ranking while variants contribute recall.
    const queryWeights = shouldExpand
      ? safeQueries.map((_, i) => (i === 0 ? 2.0 : 1.0))
      : undefined;
    results = rrfFusion(perQueryResults, 60, queryWeights);
    // Populate scores.hybrid on merged results (mirrors single-query hybrid path)
    for (const r of results) {
      r.scores.hybrid = r.score;
    }
    // Rerank after full merge — only in hybrid mode
    if (options.rerank) {
      if (mode !== 'hybrid') {
        process.stderr.write('Reranking is only supported in hybrid mode. Ignoring --rerank.\n');
      } else {
        const rerankQuery = options.intent
          ? `${effectiveQueries[0]!} ${options.intent}`
          : effectiveQueries[0]!;
        results = await applyRerank(results, rerankQuery, candidateLimit);
      }
    }
  } else {
    results = await searchByQuery(safeInput, mode, limit, snippetLength, options.rerank ?? false, candidatePaths, options.intent);
  }

  // When pre-filtering was used, scope and tag filters are already applied in SQL.
  // Only apply post-filters when no pre-filter candidate set was built.
  if (!candidatePaths) {
    results = applyScope(results, options.scope);
    if (options.tag && (!Array.isArray(options.tag) || options.tag.length > 0)) {
      results = applyTagFilter(results, options.tag);
    }
  }
  results = applyThreshold(results, threshold);
  results = results.slice(0, limit);

  const paths = results.map((r) => r.path);
  const { links, backlinks } = getLinksForPaths(paths);

  const final = results.map((r, i) => {
    const sr = toSearchResult(r);
    if (!sr.snippet || sr.snippet.length < snippetLength) {
      const fallback = getSnippetFallback(sr.path, snippetLength);
      if (fallback.length > sr.snippet.length) sr.snippet = fallback;
    }
    if (sr.snippet.length > snippetLength) sr.snippet = sr.snippet.slice(0, snippetLength);
    return {
      ...sr,
      rank: i + 1,
      links: links.get(sr.path) ?? [],
      backlinks: backlinks.get(sr.path) ?? [],
    };
  });
  searchCache.set(key, final);
  return final;
}

async function searchByQuery(
  query: string,
  mode: string,
  limit: number,
  snippetLength: number,
  rerank = false,
  candidatePaths?: Set<string> | null,
  intent?: string,
): Promise<RawResult[]> {
  if (rerank && mode !== 'hybrid') {
    process.stderr.write('Reranking is only supported in hybrid mode. Ignoring --rerank.\n');
    rerank = false;
  }

  // When intent is provided, augment query strings for BM25 and embedding
  const bm25Query = intent ? `${query} ${intent}` : query;
  const embeddingQuery = intent ? `${query} ${intent}` : query;

  if (mode === 'fulltext') {
    return searchBm25(bm25Query, limit, snippetLength, candidatePaths);
  }

  if (mode === 'title') {
    return searchFuzzyTitle(query, limit, candidatePaths);
  }

  if (mode === 'semantic') {
    const f32 = await embedQuery(embeddingQuery);
    // If embedding permanently failed after retries, return empty rather than
    // polluting results with uniform zero-vector scores.
    if (!f32) return [];
    return searchVector(f32, limit, candidatePaths);
  }

  // hybrid: RRF fusion of all three
  // embedQuery() retries on transient failures; on permanent failure it returns null
  // and vectorResults becomes [], so RRF degrades to BM25 + fuzzy (still useful).
  //
  // Use a minimum candidate pool for sub-queries so RRF has enough signal to rank
  // correctly even when limit=1. Without this, each sub-query returns only its own
  // #1 result and the BM25 winner (weight=2.0) always beats the true hybrid winner.
  // The caller (search()) already slices to `limit` after filtering.
  const candidateLimit = Math.max(limit, 20);
  const f32 = await embedQuery(embeddingQuery);
  const [bm25Results, fuzzyResults, vectorResults] = await Promise.all([
    Promise.resolve(searchBm25(bm25Query, candidateLimit, snippetLength, candidatePaths)),
    Promise.resolve(searchFuzzyTitle(query, candidateLimit, candidatePaths)),
    f32 ? searchVector(f32, candidateLimit, candidatePaths) : Promise.resolve([]),
  ]);

  // Exact alias matches (fuzzy_title=1.0) are canonical identity signals — treated like BM25.
  // Partial fuzzy matches (trigram overlap < 1.0) remain at low weight to avoid false positives.
  const exactAliasResults = fuzzyResults.filter((r) => r.scores.fuzzy_title === 1.0);
  const partialFuzzyResults = fuzzyResults.filter((r) => r.scores.fuzzy_title !== 1.0);
  let results = rrfFusion(
    [vectorResults, bm25Results, exactAliasResults, partialFuzzyResults],
    60,
    [1.0, 2.0, 2.0, 0.5],
  );

  // Populate scores.hybrid for hybrid mode — always, regardless of rerank flag
  for (const r of results) {
    r.scores.hybrid = r.score;
  }

  if (rerank) {
    const rerankQuery = intent ? `${query} ${intent}` : query;
    results = await applyRerank(results, rerankQuery, candidateLimit);
  }

  return results;
}

async function searchSimilar(notePath: string, limit: number): Promise<RawResult[]> {
  // macOS stores filenames as NFD; normalize to match DB paths
  const note = getNoteByPath(notePath.normalize('NFD'));
  if (!note) return [];

  // Embed title + content so short notes aren't disadvantaged by sparse content
  const f32 = await embedQuery(`${note.title}\n\n${note.content}`);
  if (!f32) return [];

  return (await searchVector(f32, limit + 1)).filter((r) => r.path !== note.path).slice(0, limit);
}

/**
 * Fetch one or more notes by vault-relative path.
 * Returns enriched note data (title, aliases, tags, content, links, backlinks).
 * On path miss: returns found:false with top-3 fuzzy title suggestions.
 * Results are returned in the same order as the input paths array.
 */
export function readNotes(
  paths: string[],
  options: { snippetLength?: number; related?: boolean } = {},
): ReadResult[] {
  const { snippetLength, related = true } = options;
  const results: ReadResult[] = [];

  for (const inputPath of paths) {
    const normalizedPath = inputPath.normalize('NFD');
    const note = getNoteByPath(normalizedPath);

    if (!note) {
      const basename = path.basename(inputPath, '.md');
      const suggestions = searchFuzzyTitle(basename, 3).map((r) => r.path);
      results.push({ path: inputPath, found: false, suggestions });
      continue;
    }

    let tags: string[];
    try {
      tags = JSON.parse(note.tags || '[]') as string[];
    } catch {
      tags = [];
    }

    const aliases = parseAliases(note.aliases);
    let content = note.content ?? '';
    if (snippetLength !== undefined && content.length > snippetLength) {
      content = content.slice(0, snippetLength);
    }

    let links: string[] = [];
    let backlinks: string[] = [];

    if (related) {
      const linkMap = getLinksForPaths([normalizedPath]);
      links = linkMap.links.get(normalizedPath) ?? [];
      backlinks = linkMap.backlinks.get(normalizedPath) ?? [];
    }

    results.push({
      path: note.path,
      found: true,
      title: note.title ?? '',
      aliases,
      tags,
      content,
      links,
      backlinks,
    });
  }

  return results;
}
