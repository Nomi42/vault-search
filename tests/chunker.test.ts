import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chunkNote, estimateTokens, countHeadings, buildFrontmatterPrefix } from '../src/core/chunker.js';
import { resetConfig } from '../src/core/config.js';

// Config reads from process.env, so we control it via env vars.
// resetConfig() is needed to clear the singleton cache between tests.
// Default CHUNKING_MODE is 'auto', CHUNK_WHOLE_DOC_THRESHOLD is 800.

describe('countHeadings', () => {
  it('counts headings outside code fences', () => {
    const content = '# H1\nsome text\n## H2\nmore text\n### H3\n';
    expect(countHeadings(content)).toBe(3);
  });

  it('ignores headings inside code fences', () => {
    const content = '# Real heading\n```\n## Not a heading\n```\n## Another real heading\n';
    expect(countHeadings(content)).toBe(2);
  });

  it('returns 0 for content with no headings', () => {
    expect(countHeadings('just some plain text\nwith lines')).toBe(0);
  });
});

describe('buildFrontmatterPrefix', () => {
  beforeEach(() => {
    // Reset to defaults
    delete process.env.CHUNK_FRONTMATTER_FIELDS;
  });

  it('formats frontmatter fields with pipe separator', () => {
    const fm = { sub: 'selfhosted', tags: ['bookmarking', 'self-hosting'] };
    const prefix = buildFrontmatterPrefix(fm);
    expect(prefix).toBe('sub: selfhosted | tags: bookmarking, self-hosting\n\n');
  });

  it('omits fields that are null or undefined', () => {
    const fm = { sub: 'selfhosted', tags: null, keywords: undefined };
    const prefix = buildFrontmatterPrefix(fm);
    expect(prefix).toBe('sub: selfhosted\n\n');
  });

  it('returns empty string when no configured fields are present', () => {
    const fm = { title: 'My Note', date: '2026-01-01' };
    const prefix = buildFrontmatterPrefix(fm);
    expect(prefix).toBe('');
  });

  it('handles string values directly', () => {
    const fm = { sub: 'homelab', tags: 'single-tag', keywords: 'keyword1' };
    const prefix = buildFrontmatterPrefix(fm);
    expect(prefix).toBe('sub: homelab | tags: single-tag | keywords: keyword1\n\n');
  });
});

describe('chunkNote', () => {
  beforeEach(() => {
    // Ensure auto mode with default threshold
    delete process.env.CHUNKING_MODE;
    delete process.env.CHUNK_WHOLE_DOC_THRESHOLD;
    delete process.env.CHUNK_FRONTMATTER_FIELDS;
    resetConfig(); // Clear singleton so env changes take effect
  });

  afterEach(() => {
    delete process.env.CHUNKING_MODE;
    delete process.env.CHUNK_WHOLE_DOC_THRESHOLD;
    delete process.env.CHUNK_FRONTMATTER_FIELDS;
    resetConfig();
  });

  it('short note (<800 tokens, <3 headings) produces single whole-doc chunk', () => {
    // ~100 ASCII chars = ~25 tokens, well under 800
    const content = '# My Note\n\nThis is a short note with some content about self-hosting.';
    const chunks = chunkNote(content, 512);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toContain('This is a short note');
    expect(chunks[0]!.headingChain).toEqual([]);
  });

  it('short note with frontmatter gets prefix injected', () => {
    const content = 'This is a short note about bookmarking tools.';
    const fm = { sub: 'selfhosted', tags: ['bookmarking', 'self-hosting'] };
    const chunks = chunkNote(content, 512, fm);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toMatch(/^sub: selfhosted \| tags: bookmarking, self-hosting\n\n/);
    expect(chunks[0]!.text).toContain('bookmarking tools');
  });

  it('long note with >=3 headings produces multiple heading-based chunks', () => {
    // Build a note with 4 headings and enough content
    const sections = [];
    for (let i = 1; i <= 4; i++) {
      sections.push(`## Section ${i}\n\n${'Lorem ipsum dolor sit amet. '.repeat(20)}`);
    }
    const content = sections.join('\n\n');
    const chunks = chunkNote(content, 512);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
  });

  it('heading mode injects frontmatter prefix on first chunk only', () => {
    process.env.CHUNKING_MODE = 'heading'; // force heading mode
    const sections = [];
    for (let i = 1; i <= 4; i++) {
      sections.push(`## Section ${i}\n\n${'Content for section. '.repeat(10)}`);
    }
    const content = sections.join('\n\n');
    const fm = { sub: 'homelab', tags: ['docker'] };
    const chunks = chunkNote(content, 512, fm);
    delete process.env.CHUNKING_MODE;
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    // First chunk should have the frontmatter prefix
    expect(chunks[0]!.text).toMatch(/^sub: homelab \| tags: docker\n\n/);
    // Subsequent chunks should NOT have the prefix
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i]!.text).not.toContain('sub: homelab');
    }
  });

  it('whole-doc mode forced via env', () => {
    process.env.CHUNKING_MODE = 'whole-doc';
    // Even with many headings, should produce single chunk
    const sections = [];
    for (let i = 1; i <= 5; i++) {
      sections.push(`## Section ${i}\n\n${'Some content here. '.repeat(30)}`);
    }
    const content = sections.join('\n\n');
    const chunks = chunkNote(content, 512);
    expect(chunks).toHaveLength(1);
  });

  it('heading mode forced via env produces multiple chunks even for short notes', () => {
    process.env.CHUNKING_MODE = 'heading';
    const content = '## A\n\nThis is the first section with enough content to pass the minimum length filter for chunking.\n\n## B\n\nThis is the second section with enough content to pass the minimum length filter for chunking.\n\n## C\n\nThis is the third section with enough content to pass the minimum length filter for chunking.';
    const chunks = chunkNote(content, 512);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
  });

  it('empty frontmatter fields are omitted from prefix', () => {
    const content = 'A short note.';
    const fm = { sub: undefined, tags: null, unrelated: 'value' };
    const chunks = chunkNote(content, 512, fm as any);
    expect(chunks).toHaveLength(1);
    // No prefix should be added since sub/tags/keywords are all empty
    expect(chunks[0]!.text).toBe('A short note.');
  });

  it('sliding mode forced via env', () => {
    process.env.CHUNKING_MODE = 'sliding';
    const content = 'Word '.repeat(500); // long enough for sliding window
    const chunks = chunkNote(content, 128);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
  });
});
