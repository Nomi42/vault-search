import { config } from './config.js';

interface Chunk {
  text: string;
  headingChain: string[];
}

const SKIP_PATTERNS = [
  /^#{1,6}\s*$/, // heading without content
  /^-{3,}$/, // horizontal separator
  /^(TODO|FIXME|NOTE):?\s*$/, // markers without text
  /^\[\[.+\]\]$/, // only wikilink, no surrounding text
  /^!\[.*\]\(.+\)$/, // only image embed
];

function shouldSkipChunk(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length < config.chunkMinLength || SKIP_PATTERNS.some((p) => p.test(trimmed));
}

export function estimateTokens(text: string): number {
  // Cyrillic and other non-ASCII scripts: ~1 char per token
  // ASCII (English): ~4 chars per token
  let tokens = 0;
  for (const char of text) {
    const cp = char.codePointAt(0)!;
    if (cp > 127) {
      tokens += 1; // non-ASCII (Cyrillic, CJK, etc.)
    } else {
      tokens += 0.25; // ASCII
    }
  }
  return Math.ceil(tokens);
}

interface Section {
  heading: string;
  headingChain: string[];
  body: string;
  text: string;
}

export function splitBySections(content: string): Section[] {
  const lines = content.split('\n');
  const sections: Section[] = [];
  let currentHeading = '';
  let currentHeadingChain: string[] = [];
  let currentBody: string[] = [];
  // Slots for H1–H6; null means "not set at this level"
  const headingSlots: (string | null)[] = [null, null, null, null, null, null];

  const flush = () => {
    const body = currentBody.join('\n');
    if (!shouldSkipChunk(body)) {
      const text = currentHeading ? `${currentHeading}\n${body}`.trim() : body.trim();
      sections.push({ heading: currentHeading, headingChain: currentHeadingChain, body, text });
    }
    currentBody = [];
  };

  let insideCodeFence = false;

  for (const line of lines) {
    // Track fenced code blocks (``` or ~~~) so we don't misread # comments as headings
    if (/^(`{3,}|~{3,})/.test(line)) {
      insideCodeFence = !insideCodeFence;
      currentBody.push(line);
      continue;
    }

    const match = !insideCodeFence ? /^(#{1,6})\s+/.exec(line) : null;
    if (match) {
      flush();
      currentHeading = line;
      const level = match[1]!.length; // 1–6
      headingSlots[level - 1] = line;
      // Clear all deeper levels so they don't bleed into sibling sections
      for (let i = level; i < 6; i++) headingSlots[i] = null;
      currentHeadingChain = headingSlots.filter((s): s is string => s !== null);
    } else {
      currentBody.push(line);
    }
  }
  flush();

  return sections;
}

export function slidingWindow(
  text: string,
  contextLength: number,
  overlap: number,
  headingChain: string[] = [],
): Chunk[] {
  const stepTokens = Math.max(contextLength - overlap, Math.ceil(contextLength / 2));
  const chunks: Chunk[] = [];

  let start = 0;
  while (start < text.length) {
    // Advance char by char until we reach contextLength tokens
    let end = start;
    let tokens = 0;
    while (end < text.length && tokens < contextLength) {
      const cp = text.codePointAt(end)!;
      tokens += cp > 127 ? 1 : 0.25;
      end += cp > 0xffff ? 2 : 1;
    }

    const chunk = text.slice(start, end).trim();
    if (!shouldSkipChunk(chunk)) {
      chunks.push({ text: chunk, headingChain });
    }
    if (end >= text.length) break;

    // Advance start by stepTokens worth of chars
    let stepped = 0;
    let stepTokensAccum = 0;
    while (stepped < text.length - start && stepTokensAccum < stepTokens) {
      const cp = text.codePointAt(start + stepped)!;
      stepTokensAccum += cp > 127 ? 1 : 0.25;
      stepped += cp > 0xffff ? 2 : 1;
    }
    start += stepped;
  }

  return chunks.length > 0 ? chunks : [{ text: text.trim(), headingChain }];
}

export function countHeadings(content: string): number {
  let count = 0;
  let insideCodeFence = false;
  for (const line of content.split('\n')) {
    if (/^(`{3,}|~{3,})/.test(line)) {
      insideCodeFence = !insideCodeFence;
      continue;
    }
    if (!insideCodeFence && /^#{1,6}\s+/.test(line)) {
      count++;
    }
  }
  return count;
}

export function buildFrontmatterPrefix(frontmatter: Record<string, unknown>): string {
  const fields = config.chunkFrontmatterFields;
  const parts = fields
    .filter(f => frontmatter[f] != null)
    .map(f => {
      const val = Array.isArray(frontmatter[f]) ? (frontmatter[f] as unknown[]).join(', ') : frontmatter[f];
      return `${f}: ${val}`;
    });
  return parts.length > 0 ? parts.join(' | ') + '\n\n' : '';
}

function wholeDocChunk(content: string, frontmatter: Record<string, unknown>): Chunk {
  const prefix = buildFrontmatterPrefix(frontmatter);
  return { text: (prefix + content).trim(), headingChain: [] };
}

function headingBasedChunks(content: string, contextLength: number, frontmatter: Record<string, unknown>): Chunk[] {
  const sections = splitBySections(content);

  if (sections.length <= 1) {
    const chunks = slidingWindow(content, contextLength, config.chunkOverlap, []);
    if (chunks.length > 0) {
      const prefix = buildFrontmatterPrefix(frontmatter);
      if (prefix) {
        chunks[0] = { ...chunks[0]!, text: (prefix + chunks[0]!.text).trim(), headingChain: chunks[0]!.headingChain };
      }
    }
    return chunks;
  }

  const chunks: Chunk[] = [];
  for (const section of sections) {
    if (shouldSkipChunk(section.body)) continue;
    if (estimateTokens(section.text) <= contextLength) {
      chunks.push({ text: section.text, headingChain: section.headingChain });
    } else {
      chunks.push(
        ...slidingWindow(section.text, contextLength, config.chunkOverlap, section.headingChain),
      );
    }
  }

  const result = chunks.length > 0
    ? chunks
    : slidingWindow(content, contextLength, config.chunkOverlap, []);

  // Inject frontmatter prefix into first chunk only
  if (result.length > 0) {
    const prefix = buildFrontmatterPrefix(frontmatter);
    if (prefix) {
      result[0] = { ...result[0]!, text: (prefix + result[0]!.text).trim(), headingChain: result[0]!.headingChain };
    }
  }

  return result;
}

function slidingWindowChunks(content: string, contextLength: number): Chunk[] {
  return slidingWindow(content, contextLength, config.chunkOverlap, []);
}

export function chunkNote(content: string, contextLength: number, frontmatter: Record<string, unknown> = {}): Chunk[] {
  const mode = config.chunkingMode;
  const tokens = estimateTokens(content);

  // Threshold: manual override (CHUNK_WHOLE_DOC_THRESHOLD) or model context length
  const threshold = config.chunkWholeDocThreshold || contextLength;

  if (mode === 'whole-doc' || (mode === 'auto' && tokens < threshold)) {
    return [wholeDocChunk(content, frontmatter)];
  }
  if (mode === 'heading') {
    return headingBasedChunks(content, contextLength, frontmatter);
  }
  // auto fallback (tokens >= threshold) or sliding mode
  return headingBasedChunks(content, contextLength, frontmatter);
}
