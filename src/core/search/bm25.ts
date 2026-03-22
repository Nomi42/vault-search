import { getDb } from '../db.js';
import { type RawResult, toFtsQuery } from './types.js';
import { getHeadingPathForSnippet } from './vector.js';

type FtsRow = {
  path: string;
  title: string;
  tags: string;
  aliases: string | null;
  snippet: string;
  rank: number;
};

export function searchBm25(query: string, limit: number, snippetLength = 300, candidatePaths?: Set<string> | null): RawResult[] {
  const db = getDb();
  const numTokens = Math.max(10, Math.ceil(snippetLength / 4));
  const stmt = db.prepare<[number, string, number], FtsRow>(
    `
      SELECT n.path, n.title, n.tags, n.aliases,
             snippet(notes_fts_bm25, 2, '', '', '...', ?) AS snippet,
             bm25(notes_fts_bm25, 10.0, 5.0, 1.0) AS rank
      FROM notes_fts_bm25
      JOIN notes n ON n.id = notes_fts_bm25.rowid
      WHERE notes_fts_bm25 MATCH ?
      ORDER BY rank
      LIMIT ?
    `,
  );

  try {
    // Use OR so that documents are ranked by how many query terms they match (BM25
    // naturally scores full-match documents higher).  AND was filtering out
    // relevant documents whenever a single query word (e.g. "between", "organize")
    // was absent from the document—even if that document was the best conceptual
    // match for every other term in the query.
    const rows = stmt.all(numTokens, toFtsQuery(query, 'OR'), limit);

    const results = rows.map((row) => ({
      path: row.path,
      title: row.title ?? '',
      tags: row.tags ?? '[]',
      aliases: row.aliases,
      snippet: row.snippet ?? '',
      score: Math.max(0, Math.abs(row.rank) / (1 + Math.abs(row.rank))),
      scores: {
        bm25: Math.max(0, Math.abs(row.rank) / (1 + Math.abs(row.rank))),
      },
    }));
    // Enrich BM25 snippets with heading breadcrumb from the chunks table
    for (const result of results) {
      const headingPath = getHeadingPathForSnippet(result.path, result.snippet);
      if (headingPath) result.snippet = `${headingPath}\n${result.snippet}`;
    }
    // Pre-filter: restrict to candidate paths when provided
    if (candidatePaths) {
      return results.filter(r => candidatePaths.has(r.path));
    }
    return results;
  } catch {
    return [];
  }
}
