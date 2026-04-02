/**
 * Query expansion: generate variant reformulations of a user query to improve recall.
 *
 * Currently uses simple rule-based techniques (stop-word removal, term reordering,
 * broader/narrower reformulation). Results are fed into the existing multi-query
 * RRF pipeline so the original query retains priority via weighting.
 *
 * TODO: Replace with local LLM expansion model (e.g. a small seq2seq or instruct
 * model) for higher-quality paraphrases and synonym expansion.
 */

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for',
  'of', 'with', 'by', 'from', 'is', 'are', 'was', 'were', 'be', 'been',
  'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would',
  'could', 'should', 'may', 'might', 'shall', 'can', 'need', 'must',
  'not', 'no', 'nor', 'so', 'if', 'then', 'than', 'that', 'this',
  'these', 'those', 'it', 'its', 'my', 'your', 'his', 'her', 'our',
  'their', 'what', 'which', 'who', 'whom', 'when', 'where', 'why', 'how',
  'all', 'each', 'every', 'both', 'few', 'more', 'most', 'some', 'any',
  'about', 'up', 'out', 'into', 'over', 'after', 'before', 'between',
  'under', 'above', 'just', 'also', 'very', 'often', 'still', 'already',
  'i', 'me', 'we', 'us', 'you', 'he', 'she', 'they', 'them',
]);

/**
 * Extract content words (non-stop-words) from a query string.
 */
export function extractContentWords(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 0 && !STOP_WORDS.has(w));
}

/**
 * Variant 1: Remove stop words and reverse the order of content words.
 * This creates a reformulation with different term ordering, which can
 * help BM25 and fuzzy matching find different candidates.
 *
 * Example: "docker networking setup guide" -> "guide setup networking docker"
 */
function reorderedVariant(contentWords: string[]): string {
  if (contentWords.length <= 1) return contentWords.join(' ');
  return [...contentWords].reverse().join(' ');
}

/**
 * Variant 2: Keep only the most significant 2-3 terms (broader query).
 * Drops the least distinctive terms to broaden the search.
 * Longer words are assumed to be more specific/distinctive.
 *
 * Example: "docker networking setup guide" -> "networking docker"
 */
function broaderVariant(contentWords: string[]): string {
  if (contentWords.length <= 2) return contentWords.join(' ');
  // Sort by word length descending (longer words tend to be more specific),
  // then take the top 2-3 terms
  const sorted = [...contentWords].sort((a, b) => b.length - a.length);
  const keepCount = Math.min(3, Math.max(2, Math.ceil(contentWords.length / 2)));
  return sorted.slice(0, keepCount).join(' ');
}

/**
 * Expand a single query into [original, variant1, variant2].
 *
 * - Variant 1: content words in reversed order (different term ordering)
 * - Variant 2: broader query with only the most significant terms
 *
 * If the query is too short (1 word or fewer content words), fewer variants
 * are returned to avoid degenerate expansions. The original query is always
 * the first element.
 *
 * @param query - The user's original search query
 * @returns Array of 1-3 query strings, with the original always first
 */
export function expandQuery(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [trimmed];

  const contentWords = extractContentWords(trimmed);

  // Too few content words — expansion would be degenerate
  if (contentWords.length <= 1) return [trimmed];

  const variants = new Set<string>();
  variants.add(trimmed);

  const v1 = reorderedVariant(contentWords);
  if (v1 && v1 !== trimmed.toLowerCase()) {
    variants.add(v1);
  }

  const v2 = broaderVariant(contentWords);
  if (v2 && v2 !== trimmed.toLowerCase() && v2 !== v1) {
    variants.add(v2);
  }

  return Array.from(variants);
}
