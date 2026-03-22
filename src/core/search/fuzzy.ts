import { getDb } from '../db.js';
import { type RawResult, parseAliases } from './types.js';

export function buildTrigramOrQuery(text: string): string {
  if (text.length < 3) return `"${text.replace(/"/g, '')}"`;
  const trigrams: string[] = [];
  for (let i = 0; i <= text.length - 3; i++) {
    trigrams.push(`"${text.slice(i, i + 3).replace(/"/g, '')}"`);
  }
  return trigrams.join(' OR ');
}

export function getTrigrams(text: string): Set<string> {
  const trigrams = new Set<string>();
  if (text.length < 3) {
    trigrams.add(text.toLowerCase());
    return trigrams;
  }
  for (let i = 0; i <= text.length - 3; i++) {
    trigrams.add(text.slice(i, i + 3).toLowerCase());
  }
  return trigrams;
}

export function calculateTrigramOverlap(query: string, title: string): number {
  const queryTrigrams = getTrigrams(query);
  if (queryTrigrams.size === 0) return 0;

  const titleTrigrams = getTrigrams(title);
  let matchCount = 0;
  for (const t of queryTrigrams) {
    if (titleTrigrams.has(t)) matchCount++;
  }

  return matchCount / queryTrigrams.size;
}

/**
 * Exact alias match using JS-level Unicode case-folding (NFD + toLowerCase).
 * Handles short aliases (< 3 chars) that the trigram FTS index can't tokenize,
 * and Cyrillic / non-ASCII aliases that SQLite's lower() doesn't fold correctly.
 */
export function searchByAliasExact(query: string, limit: number): RawResult[] {
  const db = getDb();
  const queryNfd = query.normalize('NFD').toLowerCase();

  const rows = db
    .prepare(
      "SELECT path, title, tags, aliases FROM notes WHERE aliases IS NOT NULL AND aliases != '[]'",
    )
    .all() as Array<{ path: string; title: string; tags: string; aliases: string }>;

  const matches: RawResult[] = [];
  for (const row of rows) {
    if (matches.length >= limit) break;
    if (parseAliases(row.aliases).some((a) => a.normalize('NFD').toLowerCase() === queryNfd)) {
      matches.push({
        path: row.path,
        title: row.title ?? '',
        tags: row.tags ?? '[]',
        aliases: row.aliases,
        snippet: '',
        score: 1.0,
        scores: { fuzzy_title: 1.0 },
      });
    }
  }
  return matches;
}

export function searchFuzzyTitle(query: string, limit: number, candidatePaths?: Set<string> | null): RawResult[] {
  // Exact alias match first — handles short aliases (< 3 chars) and Cyrillic that
  // the trigram FTS can't tokenize, ensuring they always surface in title/hybrid mode.
  const aliasExact = searchByAliasExact(query, limit);
  const aliasExactPaths = new Set(aliasExact.map((r) => r.path));

  const db = getDb();
  const ftsQuery = buildTrigramOrQuery(query);

  try {
    const ftsRows = db
      .prepare(
        `
      SELECT n.path, n.title, n.tags, n.aliases,
             bm25(notes_fts_fuzzy) AS rank
      FROM notes_fts_fuzzy
      JOIN notes n ON n.id = notes_fts_fuzzy.rowid
      WHERE notes_fts_fuzzy MATCH ?
      ORDER BY rank
      LIMIT ?
    `,
      )
      .all(ftsQuery, limit) as Array<{
      path: string;
      title: string;
      tags: string;
      aliases: string | null;
      rank: number;
    }>;

    const trigramResults = ftsRows
      .map((row) => {
        const titleOverlap = calculateTrigramOverlap(query, row.title ?? '');
        // Only consider aliases with >=3 chars — shorter strings produce no trigrams
        // in the FTS index and would always give overlap=0 anyway.
        const aliasOverlap = parseAliases(row.aliases)
          .filter((a) => a.length >= 3)
          .reduce((max, a) => Math.max(max, calculateTrigramOverlap(query, a)), 0);
        const overlap = Math.max(titleOverlap, aliasOverlap);
        const baseScore = Math.max(0, Math.abs(row.rank) / (1 + Math.abs(row.rank)));
        const adjustedScore = baseScore * overlap * overlap;

        return {
          path: row.path,
          title: row.title ?? '',
          tags: row.tags ?? '[]',
          aliases: row.aliases,
          snippet: '',
          score: adjustedScore,
          scores: {
            fuzzy_title: adjustedScore,
          },
        };
      })
      .filter((r) => r.score > 0 && !aliasExactPaths.has(r.path));

    // Alias exact matches at the front, trigram results appended (deduped)
    let combined = [...aliasExact, ...trigramResults];
    // Pre-filter: restrict to candidate paths when provided
    if (candidatePaths) {
      combined = combined.filter(r => candidatePaths.has(r.path));
    }
    return combined.slice(0, limit);
  } catch {
    let results = [...aliasExact];
    if (candidatePaths) {
      results = results.filter(r => candidatePaths.has(r.path));
    }
    return results;
  }
}
