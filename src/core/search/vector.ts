import { config } from '../config.js';
import { getDb, hasVecTable } from '../db.js';
import { embed } from '../embedder.js';
import type { RawResult } from './types.js';

// ─── Query embedding TTL cache ───────────────────────────
// Avoids re-embedding identical queries within a short window (60s).

const QUERY_CACHE_TTL_MS = 60_000;
const queryEmbeddingCache = new Map<string, { embedding: Float32Array; expires: number }>();

export function getCachedQueryEmbedding(query: string, model: string): Float32Array | null {
  const key = `${model}:${query}`;
  const cached = queryEmbeddingCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.embedding;
  queryEmbeddingCache.delete(key);
  return null;
}

export function setCachedQueryEmbedding(query: string, model: string, embedding: Float32Array): void {
  const key = `${model}:${query}`;
  queryEmbeddingCache.set(key, { embedding, expires: Date.now() + QUERY_CACHE_TTL_MS });
}

/**
 * Embed a search query. Returns null if embedding failed (already retried internally).
 * Uses a TTL cache (60s) to avoid re-embedding identical queries.
 */
export async function embedQuery(text: string): Promise<Float32Array | null> {
  // Cap query length to avoid slow embedding on very long inputs.
  // 500 chars is more than enough for any reasonable search query.
  const truncated = text.length > 500 ? text.slice(0, 500) : text;
  const model = config.apiModel;
  const cached = getCachedQueryEmbedding(truncated, model);
  if (cached) return cached;

  const [emb] = await embed([truncated], 'query');
  if (emb) {
    setCachedQueryEmbedding(truncated, model, emb);
    return emb;
  }
  // null = embedding failed (already retried internally)
  return null;
}

/**
 * Format a chunk snippet with optional heading breadcrumb.
 * Strips the leading heading line from chunk text to avoid repeating what's in headingPath.
 */
export function formatChunkSnippet(
  headingPath: string | null,
  chunkText: string,
  isNonFirst: boolean,
): string {
  const continuationPrefix = isNonFirst ? '...' : '';
  if (!headingPath) return continuationPrefix + chunkText;
  // Strip the leading heading line (e.g. "## Section\n") from chunk text — it's already
  // shown in the breadcrumb above, so displaying it again is redundant.
  const body = chunkText.replace(/^#{1,6}\s+[^\n]*\n?/, '');
  return `${headingPath}\n${continuationPrefix}${body}`;
}

/**
 * Look up the heading_path for the section containing the given BM25 snippet text.
 *
 * Strategy 1 — chunk lookup: works when the note was split into section chunks
 * (contextLength < note size). Finds the chunk whose text contains the snippet key.
 *
 * Strategy 2 — content scan fallback: used when the entire note is stored as one
 * chunk (large-context models like OpenAI text-embedding-3-small fit whole notes).
 * Finds the snippet position in notes.content, then walks backwards to build the
 * heading chain from surrounding headings.
 */
export function getHeadingPathForSnippet(notePath: string, snippetText: string): string | null {
  const db = getDb();
  const clean = snippetText
    .replace(/^\.\.\./, '')
    .replace(/\.\.\.$/, '')
    .trim();
  if (clean.length < 15) return null;
  const key = clean.slice(0, 60);

  // Strategy 1: chunk-based lookup
  try {
    const row = db
      .prepare(
        `SELECT c.heading_path FROM chunks c
         JOIN notes n ON n.id = c.note_id
         WHERE n.path = ? AND instr(c.text, ?) > 0
           AND c.heading_path IS NOT NULL
         ORDER BY c.chunk_index LIMIT 1`,
      )
      .get(notePath, key) as { heading_path: string } | undefined;
    if (row?.heading_path) return row.heading_path;
  } catch {
    // heading_path column may not exist yet (pre-reindex) — fall through to strategy 2
  }

  // Strategy 2: scan note content up to the snippet position
  const note = db.prepare('SELECT content FROM notes WHERE path = ?').get(notePath) as
    | { content: string }
    | undefined;
  if (!note?.content) return null;

  const pos = note.content.indexOf(key);
  if (pos === -1) return null;

  const before = note.content.slice(0, pos);
  const headingSlots: (string | null)[] = [null, null, null, null, null, null];
  for (const line of before.split('\n')) {
    const m = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (m) {
      const level = m[1]!.length;
      headingSlots[level - 1] = `${m[1]} ${m[2]}`;
      for (let i = level; i < 6; i++) headingSlots[i] = null;
    }
  }
  const chain = headingSlots.filter((s): s is string => s !== null);
  return chain.length > 0 ? chain.join(' > ') : null;
}

/**
 * Query a single vec table and return raw chunk rows.
 */
export function queryVecTable(
  vecTable: string,
  queryEmbedding: Float32Array,
  k: number,
): Array<{
  chunk_id: number;
  distance: number;
  note_id: number;
  chunk_index: number;
  chunk_text: string;
  heading_path: string | null;
  path: string;
  title: string;
  tags: string;
  aliases: string | null;
}> {
  const db = getDb();
  return db
    .prepare(
      `
      SELECT vc.chunk_id, vc.distance,
             c.note_id, c.chunk_index, c.text AS chunk_text, c.heading_path,
             n.path, n.title, n.tags, n.aliases
      FROM ${vecTable} AS vc
      JOIN chunks c ON c.id = vc.chunk_id
      JOIN notes n ON n.id = c.note_id
      WHERE vc.embedding MATCH ?
        AND k = ?
    `,
    )
    .all(queryEmbedding, k) as Array<{
    chunk_id: number;
    distance: number;
    note_id: number;
    chunk_index: number;
    chunk_text: string;
    heading_path: string | null;
    path: string;
    title: string;
    tags: string;
    aliases: string | null;
  }>;
}

/**
 * Aggregate chunk rows into per-note RawResults (best chunk per note).
 */
export function aggregateChunkRows(
  rows: Array<{
    chunk_id: number;
    distance: number;
    note_id: number;
    chunk_index: number;
    chunk_text: string;
    heading_path: string | null;
    path: string;
    title: string;
    tags: string;
    aliases: string | null;
  }>,
  limit: number,
): RawResult[] {
  const noteMap = new Map<number, { distance: number; row: (typeof rows)[0] }>();
  for (const row of rows) {
    const existing = noteMap.get(row.note_id);
    if (!existing || row.distance < existing.distance) {
      noteMap.set(row.note_id, { distance: row.distance, row });
    }
  }

  return Array.from(noteMap.values())
    .sort((a, b) => a.distance - b.distance)
    .slice(0, limit)
    .map(({ distance, row }) => {
      // L2 distance for unit vectors: 0 = identical, 2 = opposite
      const similarity = Math.max(0, 1 - distance / 2);
      return {
        path: row.path,
        title: row.title ?? '',
        tags: row.tags ?? '[]',
        aliases: row.aliases,
        snippet: formatChunkSnippet(row.heading_path, row.chunk_text, row.chunk_index > 0),
        chunkText: row.chunk_text,
        score: similarity,
        scores: { semantic: similarity },
      };
    });
}

export async function searchVector(queryEmbedding: Float32Array, limit: number, candidatePaths?: Set<string> | null): Promise<RawResult[]> {
  if (!hasVecTable()) return [];

  try {
    const rows = queryVecTable('vec_chunks', queryEmbedding, limit * 5);
    // Pre-filter: restrict to candidate paths when provided
    const filtered = candidatePaths ? rows.filter(r => candidatePaths.has(r.path)) : rows;
    return aggregateChunkRows(filtered, limit);
  } catch {
    // Table may not exist or be corrupt — skip gracefully
    return [];
  }
}
