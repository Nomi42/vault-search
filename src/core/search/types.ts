export interface NoteReadResult {
  path: string;
  found: true;
  title: string;
  aliases: string[];
  tags: string[];
  content: string;
  links: string[];
  backlinks: string[];
}

export interface NoteReadMiss {
  path: string;
  found: false;
  suggestions: string[];
}

export type ReadResult = NoteReadResult | NoteReadMiss;

export interface SearchResult {
  path: string;
  title: string;
  tags: string[];
  aliases: string[];
  score: number;
  rank?: number; // 1-based position in the result set (populated by search())
  depth?: number; // only present in related mode (negative = backlink direction)
  snippet: string;
  matchedBy: string[];
  links: string[];
  backlinks: string[];
  scores: {
    semantic: number | null;
    bm25: number | null;
    fuzzy_title: number | null;
    hybrid: number | null;
  };
}

export interface SearchOptions {
  mode?: 'hybrid' | 'semantic' | 'fulltext' | 'title';
  scope?: string | string[];
  limit?: number;
  threshold?: number;
  tag?: string | string[];
  related?: boolean;
  depth?: number;
  direction?: 'outgoing' | 'backlinks' | 'both';
  snippetLength?: number;
  /** Explicit note path for similarity/related lookup — overrides the input heuristic */
  notePath?: string;
  rerank?: boolean;
  /**
   * Multi-query fan-out: run parallel searches for each query and merge via RRF.
   * Use when you have 2–4 reformulations of the same question.
   * Reranking (if enabled) is applied once after all results are merged.
   * When length <= 1, falls back to single-query behaviour.
   */
  queries?: string[];
  /** Generic frontmatter filter: key=value pairs matched against note_metadata JSON */
  filter?: Record<string, string>;
  /** Filter by subreddit (structured metadata) — deprecated, use filter.sub */
  sub?: string;
  /** Filter by note type (reddit-save, research, etc.) — deprecated, use filter.type */
  noteType?: string;
  /** Only notes created after date (YYYY-MM-DD) */
  after?: string;
  /** Only notes created before date (YYYY-MM-DD) */
  before?: string;
  /**
   * Disambiguation hint for overloaded query terms.
   * Threaded through the search pipeline to bias results toward the intended meaning.
   * Example: query="performance" intent="web application load times" biases toward web perf.
   */
  intent?: string;
  /**
   * Automatic query expansion: generate 2 variant reformulations and merge via
   * multi-query RRF. The original query receives 2x weight in fusion.
   * Only applies to single-query text searches (ignored when queries[] has >1 entry).
   */
  expand?: boolean;
}

export interface RawResult {
  path: string;
  title: string;
  tags: string;
  aliases?: string | null;
  snippet: string;
  score: number;
  chunkText?: string; // best chunk text for reranker input
  scores: {
    semantic?: number;
    bm25?: number;
    fuzzy_title?: number;
    hybrid?: number; // RRF score, set when mode='hybrid'
  };
}

export function parseAliases(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    return JSON.parse(raw) as string[];
  } catch {
    return [];
  }
}

export function sanitizeFtsQuery(query: string): string {
  return query
    .replace(/["*^()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function toFtsQuery(query: string, operator: 'AND' | 'OR' = 'AND'): string {
  const clean = sanitizeFtsQuery(query);
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length === 0) return '""';
  return words.map((w) => `"${w}"*`).join(` ${operator} `);
}

export function matchesScopeFilter(notePath: string, scope: string | string[]): boolean {
  const scopes = (Array.isArray(scope) ? scope : [scope]).map((s) => s.normalize('NFD'));
  const includes = scopes.filter((s) => !s.startsWith('-'));
  const excludes = scopes.filter((s) => s.startsWith('-')).map((s) => s.slice(1));
  if (excludes.some((ex) => notePath.startsWith(ex))) return false;
  if (includes.length === 0) return true;
  return includes.some((inc) => notePath.startsWith(inc));
}

export function applyScope(results: RawResult[], scope?: string | string[]): RawResult[] {
  if (!scope) return results;
  return results.filter((r) => matchesScopeFilter(r.path, scope));
}

export function applyThreshold(results: RawResult[], threshold: number): RawResult[] {
  return results.filter((r) => r.score >= threshold);
}

export function matchesTagFilter(tags: string[], tag: string | string[]): boolean {
  const filters = Array.isArray(tag) ? tag : [tag];
  const includes = filters.filter((t) => !t.startsWith('-')).map((t) => t.toLowerCase());
  const excludes = filters.filter((t) => t.startsWith('-')).map((t) => t.slice(1).toLowerCase());
  const lowerTags = tags.map((t) => t.toLowerCase());
  if (excludes.some((ex) => lowerTags.some((t) => t === ex || t.includes(ex)))) return false;
  if (includes.length === 0) return true;
  return includes.some((inc) => lowerTags.some((t) => t === inc || t.includes(inc)));
}

export function applyTagFilter(results: RawResult[], tag: string | string[]): RawResult[] {
  return results.filter((r) => {
    try {
      const tags = JSON.parse(r.tags || '[]') as string[];
      return matchesTagFilter(tags, tag);
    } catch {
      return false;
    }
  });
}

export function toSearchResult(r: RawResult): SearchResult {
  let tags: string[];
  try {
    tags = JSON.parse(r.tags || '[]') as string[];
  } catch {
    tags = [];
  }
  const aliases = parseAliases(r.aliases);
  const matchedBy: string[] = [];
  if (r.scores.semantic != null) matchedBy.push('semantic');
  if (r.scores.bm25 != null) matchedBy.push('bm25');
  if (r.scores.fuzzy_title != null) matchedBy.push('title');
  const { chunkText: _chunkText, ...rest } = r;
  return {
    ...rest,
    tags,
    aliases,
    matchedBy,
    links: [],
    backlinks: [],
    scores: {
      semantic: r.scores.semantic ?? null,
      bm25: r.scores.bm25 ?? null,
      fuzzy_title: r.scores.fuzzy_title ?? null,
      hybrid: r.scores.hybrid ?? null,
    },
  };
}
