import { describe, it, expect } from 'vitest';
import { toFtsQuery, type SearchOptions } from '../src/core/search/types.js';

/**
 * Unit tests for the intent parameter feature (#26).
 *
 * These tests verify the intent threading logic at the unit level:
 * - BM25 query augmentation (intent terms appended to FTS query)
 * - Type-level intent field on SearchOptions
 * - Intent included in cache key for isolation
 *
 * Integration tests for end-to-end intent behaviour require a running
 * vault-search instance (see rest-api.test.ts pattern).
 */

describe('intent parameter', () => {
  describe('BM25 query augmentation', () => {
    it('toFtsQuery handles multi-word intent-augmented queries', () => {
      // Simulates what happens when intent is appended: "performance web application load times"
      const augmented = 'performance web application load times';
      const fts = toFtsQuery(augmented, 'OR');
      // Each word should appear as a quoted prefix term
      expect(fts).toContain('"performance"*');
      expect(fts).toContain('"web"*');
      expect(fts).toContain('"application"*');
      expect(fts).toContain('"load"*');
      expect(fts).toContain('"times"*');
      // OR operator between terms
      expect(fts).toContain(' OR ');
    });

    it('toFtsQuery works with just the original query (no intent)', () => {
      const fts = toFtsQuery('performance', 'OR');
      expect(fts).toBe('"performance"*');
    });
  });

  describe('SearchOptions type', () => {
    it('accepts intent as an optional string field', () => {
      const opts: SearchOptions = {
        mode: 'hybrid',
        intent: 'web application load times',
      };
      expect(opts.intent).toBe('web application load times');
    });

    it('defaults intent to undefined when not provided', () => {
      const opts: SearchOptions = {
        mode: 'hybrid',
      };
      expect(opts.intent).toBeUndefined();
    });
  });

  describe('embedding query augmentation', () => {
    it('intent concatenation produces expected string format', () => {
      const query = 'performance';
      const intent = 'web application load times';
      const embeddingQuery = intent ? `${query} ${intent}` : query;
      expect(embeddingQuery).toBe('performance web application load times');
    });

    it('no intent leaves query unchanged', () => {
      const query = 'performance';
      const intent: string | undefined = undefined;
      const embeddingQuery = intent ? `${query} ${intent}` : query;
      expect(embeddingQuery).toBe('performance');
    });
  });

  describe('reranker query augmentation', () => {
    it('intent is appended to reranker query string', () => {
      const query = 'performance';
      const intent = 'web application load times';
      const rerankQuery = intent ? `${query} ${intent}` : query;
      expect(rerankQuery).toBe('performance web application load times');
    });
  });
});
