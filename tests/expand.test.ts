import { describe, it, expect } from 'vitest';
import { expandQuery, extractContentWords } from '../src/core/search/expand.js';

describe('extractContentWords', () => {
  it('removes stop words and lowercases', () => {
    const words = extractContentWords('The Docker Networking Setup Guide');
    expect(words).toEqual(['docker', 'networking', 'setup', 'guide']);
  });

  it('returns empty array for all stop words', () => {
    expect(extractContentWords('the and or but')).toEqual([]);
  });

  it('handles empty string', () => {
    expect(extractContentWords('')).toEqual([]);
  });

  it('handles single content word', () => {
    expect(extractContentWords('kubernetes')).toEqual(['kubernetes']);
  });
});

describe('expandQuery', () => {
  it('returns original for empty query', () => {
    expect(expandQuery('')).toEqual(['']);
  });

  it('returns original for whitespace-only query', () => {
    expect(expandQuery('   ')).toEqual(['']);
  });

  it('returns only original for single content word', () => {
    const result = expandQuery('kubernetes');
    expect(result).toHaveLength(1);
    expect(result[0]).toBe('kubernetes');
  });

  it('returns only original for single content word with stop words', () => {
    const result = expandQuery('the kubernetes');
    expect(result).toHaveLength(1);
    expect(result[0]).toBe('the kubernetes');
  });

  it('original query is always first element', () => {
    const query = 'docker networking setup';
    const result = expandQuery(query);
    expect(result[0]).toBe(query);
  });

  it('generates 2-3 variants for multi-word queries', () => {
    const result = expandQuery('docker networking setup guide');
    expect(result.length).toBeGreaterThanOrEqual(2);
    expect(result.length).toBeLessThanOrEqual(3);
  });

  it('variant 1 reverses content word order', () => {
    const result = expandQuery('docker networking setup');
    // The reversed variant should contain the same content words in reverse
    expect(result).toContain('setup networking docker');
  });

  it('variant 2 is a broader query with fewer terms', () => {
    const result = expandQuery('docker networking setup guide');
    // Should have a variant that is shorter than the original
    const shorter = result.filter((v) => v.split(/\s+/).length < 4);
    expect(shorter.length).toBeGreaterThan(0);
  });

  it('does not produce duplicate variants', () => {
    const result = expandQuery('docker networking setup guide');
    const unique = new Set(result);
    expect(unique.size).toBe(result.length);
  });

  it('handles two-word queries', () => {
    const result = expandQuery('machine learning');
    expect(result.length).toBeGreaterThanOrEqual(2);
    expect(result[0]).toBe('machine learning');
    // Reversed variant
    expect(result).toContain('learning machine');
  });

  it('produces meaningful variants for real queries', () => {
    const result = expandQuery('obsidian vault backup strategy');
    expect(result.length).toBeGreaterThanOrEqual(2);
    // All variants should be non-empty strings
    for (const v of result) {
      expect(v.trim().length).toBeGreaterThan(0);
    }
  });
});
