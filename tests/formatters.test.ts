import { describe, expect, it } from 'vitest';
import {
  formatSearchXml,
  formatSearchCsv,
  formatSearchMd,
  formatSearchFiles,
  formatReadXml,
  formatReadCsv,
  formatReadMd,
  formatReadFiles,
  formatStatusXml,
  formatStatusCsv,
  formatStatusMd,
  type SearchResult,
  type ReadResult,
} from '../src/formatters.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const searchResults: SearchResult[] = [
  {
    path: 'notes/hello.md',
    title: 'Hello World',
    tags: ['greeting', 'test'],
    snippet: 'Hello, world!',
    score: 0.95,
    matchedBy: ['fulltext'],
    links: ['notes/other.md'],
    backlinks: [],
    scores: { bm25: 0.9, semantic: null, fuzzy_title: null, hybrid: null },
    rank: 1,
    aliases: [],
  },
  {
    path: 'notes/foo.md',
    title: 'Foo Bar',
    tags: [],
    snippet: 'Something about foo & bar <baz>',
    score: 0.42,
    matchedBy: ['semantic'],
    links: [],
    backlinks: ['notes/hello.md'],
    scores: { semantic: 0.42, bm25: null, fuzzy_title: null, hybrid: null },
    rank: 2,
    aliases: ['FB'],
  },
];

const readResults: ReadResult[] = [
  {
    path: 'notes/hello.md',
    found: true,
    title: 'Hello World',
    aliases: [],
    tags: ['greeting'],
    content: '# Hello\nWorld',
    links: ['notes/other.md'],
    backlinks: [],
  },
  {
    path: 'notes/missing.md',
    found: false,
    suggestions: ['notes/missing2.md'],
  },
];

const statusOutput: Record<string, unknown> = {
  vault: '/home/user/vault',
  total: 100,
  indexed: 95,
  pending: 5,
  version: '2.1.0',
};

// ---------------------------------------------------------------------------
// Search formatters
// ---------------------------------------------------------------------------

describe('formatSearchXml', () => {
  it('produces valid XML with escaped characters', () => {
    const xml = formatSearchXml(searchResults);
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<results>');
    expect(xml).toContain('<path>notes/hello.md</path>');
    expect(xml).toContain('<score>0.95</score>');
    // XML escaping of & and <
    expect(xml).toContain('foo &amp; bar &lt;baz&gt;');
    expect(xml).toContain('</results>');
  });

  it('handles empty results', () => {
    const xml = formatSearchXml([]);
    expect(xml).toContain('<results>');
    expect(xml).toContain('</results>');
  });
});

describe('formatSearchCsv', () => {
  it('produces CSV with header and data rows', () => {
    const csv = formatSearchCsv(searchResults);
    const lines = csv.split('\n');
    expect(lines[0]).toBe('path,title,score,snippet');
    expect(lines[1]).toBe('notes/hello.md,Hello World,0.95,"Hello, world!"');
    expect(lines).toHaveLength(3);
  });

  it('escapes fields containing commas and quotes', () => {
    const results: SearchResult[] = [
      {
        path: 'a,b.md',
        title: 'He said "hi"',
        tags: [],
        snippet: 'test',
        score: 0.5,
        matchedBy: ['fulltext'],
        links: [],
        backlinks: [],
        scores: { semantic: null, bm25: null, fuzzy_title: null, hybrid: null },
        rank: 1,
        aliases: [],
      },
    ];
    const csv = formatSearchCsv(results);
    const lines = csv.split('\n');
    expect(lines[1]).toBe('"a,b.md","He said ""hi""",0.5,test');
  });
});

describe('formatSearchMd', () => {
  it('produces a markdown table', () => {
    const md = formatSearchMd(searchResults);
    const lines = md.split('\n');
    expect(lines[0]).toContain('| Path |');
    expect(lines[1]).toContain('| --- |');
    expect(lines[2]).toContain('notes/hello.md');
    expect(lines).toHaveLength(4); // header + separator + 2 rows
  });
});

describe('formatSearchFiles', () => {
  it('outputs one path per line', () => {
    const out = formatSearchFiles(searchResults);
    expect(out).toBe('notes/hello.md\nnotes/foo.md');
  });

  it('handles empty results', () => {
    expect(formatSearchFiles([])).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Read formatters
// ---------------------------------------------------------------------------

describe('formatReadXml', () => {
  it('produces valid XML for found notes', () => {
    const xml = formatReadXml(readResults);
    expect(xml).toContain('<notes>');
    expect(xml).toContain('<note>');
    expect(xml).toContain('<path>notes/hello.md</path>');
    expect(xml).toContain('<found>true</found>');
    expect(xml).toContain('<title>Hello World</title>');
    expect(xml).toContain('</notes>');
  });

  it('handles miss results', () => {
    const xml = formatReadXml(readResults);
    expect(xml).toContain('<found>false</found>');
  });
});

describe('formatReadCsv', () => {
  it('produces CSV with header', () => {
    const csv = formatReadCsv(readResults);
    expect(csv.startsWith('path,title,content')).toBe(true);
  });

  it('handles multiline content by quoting', () => {
    const csv = formatReadCsv(readResults);
    // Content with newline should be quoted in CSV
    expect(csv).toContain('"# Hello\nWorld"');
  });
});

describe('formatReadMd', () => {
  it('produces a markdown table', () => {
    const md = formatReadMd(readResults);
    expect(md).toContain('| Path |');
    expect(md).toContain('notes/hello.md');
  });
});

describe('formatReadFiles', () => {
  it('outputs one path per line', () => {
    const out = formatReadFiles(readResults);
    expect(out).toBe('notes/hello.md\nnotes/missing.md');
  });
});

// ---------------------------------------------------------------------------
// Status formatters
// ---------------------------------------------------------------------------

describe('formatStatusXml', () => {
  it('produces valid XML', () => {
    const xml = formatStatusXml(statusOutput);
    expect(xml).toContain('<status>');
    expect(xml).toContain('<vault>/home/user/vault</vault>');
    expect(xml).toContain('<total>100</total>');
    expect(xml).toContain('</status>');
  });
});

describe('formatStatusCsv', () => {
  it('produces key-value CSV', () => {
    const csv = formatStatusCsv(statusOutput);
    const lines = csv.split('\n');
    expect(lines[0]).toBe('key,value');
    expect(lines).toContain('vault,/home/user/vault');
    expect(lines).toContain('total,100');
  });
});

describe('formatStatusMd', () => {
  it('produces a markdown table', () => {
    const md = formatStatusMd(statusOutput);
    expect(md).toContain('| Key |');
    expect(md).toContain('vault');
    expect(md).toContain('/home/user/vault');
  });
});
