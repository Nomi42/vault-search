import path from 'node:path';
import { getDb, getLinksForPaths } from '../db.js';
import { type SearchResult, parseAliases } from './types.js';

/** Get the first maxChars characters of a note's content as a fallback snippet. */
export function getSnippetFallback(notePath: string, maxChars: number): string {
  const db = getDb();
  const note = db.prepare('SELECT content FROM notes WHERE path = ?').get(notePath) as
    | { content: string }
    | undefined;
  if (!note?.content) return '';
  return note.content.slice(0, maxChars).trim();
}

/**
 * Extract the sentence/line context around a wikilink [[target]] inside a note.
 * contentNotePath: the note whose content we search in
 * linkedNotePath:  the target note we're looking for a link to
 */
export function getLinkContext(contentNotePath: string, linkedNotePath: string, windowSize = 300): string {
  const db = getDb();
  const note = db.prepare('SELECT content FROM notes WHERE path = ?').get(contentNotePath) as
    | { content: string }
    | undefined;
  if (!note?.content) return '';

  const basename = path.basename(linkedNotePath, '.md');
  // Match [[basename]], [[basename|alias]], [[basename#heading]], [[folder/basename]], etc.
  const escaped = basename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`\\[\\[(?:[^\\]|#]*\\/)?${escaped}(?:[|#][^\\]]*)?\\]\\]`, 'i');

  const match = regex.exec(note.content);
  if (!match) return '';

  let start = Math.max(0, match.index - windowSize);
  let end = Math.min(note.content.length, match.index + match[0].length + windowSize);

  // Snap to word boundaries so we don't cut mid-word
  if (start > 0) {
    while (start < match.index && !/\s/.test(note.content[start]!)) start++;
  }
  if (end < note.content.length) {
    while (end > match.index + match[0].length && !/\s/.test(note.content[end - 1]!)) end--;
  }

  const prefix = start > 0 ? '...' : '';
  const suffix = end < note.content.length ? '...' : '';
  // Preserve newlines so CLI can strip line-based markdown (headings, blockquotes)
  return prefix + note.content.slice(start, end).trim() + suffix;
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- primary search aggregation pipeline, intentionally dense
export function searchRelated(
  notePath: string,
  maxDepth: number,
  direction: 'outgoing' | 'backlinks' | 'both' = 'both',
  snippetLength = 300,
): SearchResult[] {
  const db = getDb();
  const sourcePath = notePath.normalize('NFD');
  const results: SearchResult[] = [];

  const makeResult = (notePth: string, depth: number, snippet: string): SearchResult | null => {
    const note = db
      .prepare('SELECT path, title, tags, aliases FROM notes WHERE path = ?')
      .get(notePth) as
      | { path: string; title: string; tags: string; aliases: string | null }
      | undefined;
    if (!note) return null;
    let tags: string[];
    try {
      tags = JSON.parse(note.tags || '[]') as string[];
    } catch {
      tags = [];
    }
    return {
      path: note.path,
      title: note.title ?? '',
      tags,
      aliases: parseAliases(note.aliases),
      score: 1 / (1 + Math.abs(depth)),
      depth,
      snippet,
      matchedBy: depth === 0 ? ['source'] : depth > 0 ? ['link'] : ['backlink'],
      links: [],
      backlinks: [],
      scores: { semantic: null, bm25: null, fuzzy_title: null, hybrid: null },
    };
  };

  // Source note at depth 0
  const source = makeResult(sourcePath, 0, '');
  if (!source) return [];
  results.push(source);

  // Forward BFS — follow outgoing links (+depth)
  if (direction === 'outgoing' || direction === 'both') {
    const visitedFwd = new Set<string>([sourcePath]);
    let frontier = [sourcePath];
    for (let d = 1; d <= maxDepth; d++) {
      const next: string[] = [];
      for (const parentPath of frontier) {
        const links = db
          .prepare('SELECT to_path FROM links WHERE from_path = ?')
          .all(parentPath) as { to_path: string }[];
        for (const { to_path } of links) {
          if (!visitedFwd.has(to_path)) {
            visitedFwd.add(to_path);
            const snippet = getLinkContext(parentPath, to_path, snippetLength);
            const r = makeResult(to_path, d, snippet);
            if (r) results.push(r);
            next.push(to_path);
          }
        }
      }
      frontier = next;
      if (frontier.length === 0) break;
    }
  }

  // Backward BFS — follow backlinks (-depth)
  if (direction === 'backlinks' || direction === 'both') {
    const visitedBwd = new Set<string>([sourcePath]);
    let frontier = [sourcePath];
    for (let d = 1; d <= maxDepth; d++) {
      const next: string[] = [];
      for (const parentPath of frontier) {
        const backlinks = db
          .prepare('SELECT from_path FROM links WHERE to_path = ?')
          .all(parentPath) as { from_path: string }[];
        for (const { from_path } of backlinks) {
          if (!visitedBwd.has(from_path)) {
            visitedBwd.add(from_path);
            const snippet = getLinkContext(from_path, parentPath, snippetLength);
            const r = makeResult(from_path, -d, snippet);
            if (r) results.push(r);
            next.push(from_path);
          }
        }
      }
      frontier = next;
      if (frontier.length === 0) break;
    }
  }

  // Sort: -N ... -1, 0, +1 ... +N
  results.sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0));

  // Populate links/backlinks for all results
  const paths = results.map((r) => r.path);
  const { links, backlinks } = getLinksForPaths(paths);
  for (const r of results) {
    r.links = links.get(r.path) ?? [];
    r.backlinks = backlinks.get(r.path) ?? [];
  }

  return results;
}
