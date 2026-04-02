/**
 * Output formatters for CLI commands.
 *
 * Each formatter converts structured data into a string ready for stdout.
 * Supported formats: json, xml, csv, md, files.
 */

import type {
  SearchResult,
  ReadResult,
} from './core/search/types.js';

export type { SearchResult, ReadResult };

export type OutputFormat = 'json' | 'xml' | 'csv' | 'md' | 'files';

// ---------------------------------------------------------------------------
// XML helpers
// ---------------------------------------------------------------------------

/** Escape special XML characters. */
function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlElement(tag: string, value: unknown, indent = '    '): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return `${indent}<${tag}/>`;
    const items = value.map((v) => `${indent}  <item>${escapeXml(String(v))}</item>`).join('\n');
    return `${indent}<${tag}>\n${items}\n${indent}</${tag}>`;
  }
  return `${indent}<${tag}>${escapeXml(String(value ?? ''))}</${tag}>`;
}

// ---------------------------------------------------------------------------
// CSV helpers
// ---------------------------------------------------------------------------

/** Escape a CSV field: wrap in quotes if it contains comma, quote, or newline. */
function csvField(value: unknown): string {
  const s = String(value ?? '');
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function csvRow(fields: unknown[]): string {
  return fields.map(csvField).join(',');
}

// ---------------------------------------------------------------------------
// Markdown helpers
// ---------------------------------------------------------------------------

/** Escape pipe characters for markdown table cells. */
function mdCell(value: unknown): string {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, ' ');
}

function mdTable(headers: string[], rows: unknown[][]): string {
  const headerRow = `| ${headers.map(mdCell).join(' | ')} |`;
  const separator = `| ${headers.map(() => '---').join(' | ')} |`;
  const dataRows = rows.map((row) => `| ${row.map(mdCell).join(' | ')} |`);
  return [headerRow, separator, ...dataRows].join('\n');
}

// ---------------------------------------------------------------------------
// Search result formatters
// ---------------------------------------------------------------------------

export function formatSearchXml(results: SearchResult[]): string {
  const items = results.map((r) => {
    const fields = [
      xmlElement('path', r.path),
      xmlElement('title', r.title),
      xmlElement('score', r.score),
      xmlElement('snippet', r.snippet),
      xmlElement('matchedBy', r.matchedBy),
      xmlElement('tags', r.tags),
    ];
    return `  <result>\n${fields.join('\n')}\n  </result>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<results>\n${items.join('\n')}\n</results>`;
}

export function formatSearchCsv(results: SearchResult[]): string {
  const header = csvRow(['path', 'title', 'score', 'snippet']);
  const rows = results.map((r) => csvRow([r.path, r.title, r.score, r.snippet]));
  return [header, ...rows].join('\n');
}

export function formatSearchMd(results: SearchResult[]): string {
  const headers = ['Path', 'Title', 'Score', 'Snippet'];
  const rows = results.map((r) => [r.path, r.title, r.score.toFixed(2), r.snippet ?? '']);
  return mdTable(headers, rows);
}

export function formatSearchFiles(results: SearchResult[]): string {
  return results.map((r) => r.path).join('\n');
}

// ---------------------------------------------------------------------------
// Read result formatters
// ---------------------------------------------------------------------------

/** Extract a field from a ReadResult union, returning a fallback for misses. */
function readField<K extends string>(r: ReadResult, key: K, fallback = ''): string {
  if (key in r) return String((r as unknown as Record<string, unknown>)[key] ?? fallback);
  return fallback;
}

export function formatReadXml(results: ReadResult[]): string {
  const items = results.map((r) => {
    const fields = [
      xmlElement('path', r.path),
      xmlElement('found', r.found),
    ];
    if (r.found) {
      fields.push(
        xmlElement('title', r.title),
        xmlElement('content', r.content),
        xmlElement('tags', r.tags),
      );
    }
    return `  <note>\n${fields.join('\n')}\n  </note>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<notes>\n${items.join('\n')}\n</notes>`;
}

export function formatReadCsv(results: ReadResult[]): string {
  const header = csvRow(['path', 'title', 'content']);
  const rows = results.map((r) =>
    csvRow([r.path, readField(r, 'title'), readField(r, 'content')]),
  );
  return [header, ...rows].join('\n');
}

export function formatReadMd(results: ReadResult[]): string {
  const headers = ['Path', 'Title', 'Content'];
  const rows = results.map((r) => [r.path, readField(r, 'title'), readField(r, 'content')]);
  return mdTable(headers, rows);
}

export function formatReadFiles(results: ReadResult[]): string {
  return results.map((r) => r.path).join('\n');
}

// ---------------------------------------------------------------------------
// Status formatters
// ---------------------------------------------------------------------------

export function formatStatusXml(output: Record<string, unknown>): string {
  const fields = Object.entries(output).map(([key, value]) => xmlElement(key, value));
  return `<?xml version="1.0" encoding="UTF-8"?>\n<status>\n${fields.join('\n')}\n</status>`;
}

export function formatStatusCsv(output: Record<string, unknown>): string {
  const header = csvRow(['key', 'value']);
  const rows = Object.entries(output).map(([key, value]) =>
    csvRow([key, Array.isArray(value) ? value.join(';') : value]),
  );
  return [header, ...rows].join('\n');
}

export function formatStatusMd(output: Record<string, unknown>): string {
  const headers = ['Key', 'Value'];
  const rows = Object.entries(output).map(([key, value]) => [
    key,
    Array.isArray(value) ? value.join(', ') : String(value ?? ''),
  ]);
  return mdTable(headers, rows);
}
