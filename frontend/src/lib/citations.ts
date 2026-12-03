/**
 * Citation utilities for frontend report rendering and chat source resolution.
 */

export interface ParsedCitation {
  index: number;
  raw: string;
}

/** Where a cited source came from: the user's library or their knowledge graph. */
export type SourceOrigin = 'library' | 'graph';

export type ReferencedSourceType = 'youtube' | 'graph' | 'document' | 'web';

export interface ReferencedSourceItem {
  key: string;
  sourceId?: string;
  sourceTitle: string;
  /** The primary number the answer text uses for this source, e.g. 3 for "[3]". */
  displayIndex: number;
  /** All citation numbers mapped to this source (multiple chunks from one source share a group). */
  citationIndices?: number[];
  sourceType: ReferencedSourceType;
  origin: SourceOrigin;
  /** Graph concepts that linked a library source to the question, if any. */
  matchedEntities: string[];
  snippets: string[];
  url?: string;
  isExplicitlyCited: boolean;
}

/** Marker the backend puts between an answer and its auto-generated reference list. */
export const REFERENCES_MARKER = '\n\n---\n**References**\n';

const TRAILING_CLAIM_PUNCT = new Set([' ', '.', '!', '?', ';', ':', ',']);
const DOCUMENT_TYPES = new Set(['pdf', 'docx', 'txt', 'file']);
const DOCUMENT_EXTENSIONS = ['.pdf', '.docx', '.txt'];

function stripMarkdownLinks(text: string): string {
  let result = '';
  let cursor = 0;
  let searchFrom = 0;

  while (searchFrom < text.length) {
    const openBracket = text.indexOf('[', searchFrom);
    if (openBracket === -1) break;

    const closeBracket = text.indexOf(']', openBracket + 1);
    if (closeBracket === -1) break;

    if (closeBracket === openBracket + 1 || text[closeBracket + 1] !== '(') {
      searchFrom = closeBracket + 1;
      continue;
    }

    const closeParen = text.indexOf(')', closeBracket + 2);
    if (closeParen === -1) break;

    result += text.slice(cursor, openBracket) + text.slice(openBracket + 1, closeBracket);
    cursor = closeParen + 1;
    searchFrom = cursor;
  }

  return cursor === 0 ? text : result + text.slice(cursor);
}

function trimTrailingClaimPunct(text: string): string {
  let end = text.length;
  while (end > 0 && TRAILING_CLAIM_PUNCT.has(text.charAt(end - 1))) {
    end -= 1;
  }
  return end === text.length ? text : text.slice(0, end);
}

/**
 * Comparable form of a cited sentence: no [n] markers or markdown punctuation, lowercase, single spaces, no end
 * punctuation. Mirrors `claim_key` in backend/app/agent/evidence.py, which keys the evidence quotes the same way.
 */
export function claimKey(text: string): string {
  const cleaned = stripMarkdownLinks(text.replace(/\[\d{1,3}\]/g, ''))
    .replace(/[*_`~]/g, '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
  return trimTrailingClaimPunct(cleaned);
}

/** Splits an answer into its body and the trailing reference list (empty when there is none). */
export function splitReferences(content: string): { body: string; references: string } {
  const at = content.lastIndexOf(REFERENCES_MARKER);
  if (at < 0) return { body: content, references: '' };
  return { body: content.slice(0, at), references: content.slice(at + REFERENCES_MARKER.length) };
}

/**
 * Extracts all unique citation numbers [1], [2], etc. from markdown text.
 */
export function extractCitationsFromMarkdown(markdown: string): ParsedCitation[] {
  const regex = /\[(\d+)\]/g;
  const citations: ParsedCitation[] = [];
  const seen = new Set<number>();

  let match;
  while ((match = regex.exec(markdown)) !== null) {
    const num = Number.parseInt(match[1]!, 10);
    if (!seen.has(num)) {
      seen.add(num);
      citations.push({
        index: num,
        raw: match[0],
      });
    }
  }

  return citations.sort((a, b) => a.index - b.index);
}

/**
 * Resolves raw message citations into unique, actual referenced sources:
 * 1. Groups duplicate chunks belonging to the same source.
 * 2. If the response text uses numerical citations [1], [2], filters down to only the sources actually referenced.
 * 3. Identifies whether sources come from Normal RAG (YouTube, Docs, Web) or Knowledge Graph relationships.
 * 4. Re-assigns clean sequential display indices.
 */
/** Citation payloads arrive in several shapes (chat SSE, stored messages, graph hits). */
export interface RawCitation {
  source_id?: string | null;
  sourceId?: string;
  source_title?: string;
  title?: string;
  citation_index?: number;
  canonical_uri?: string;
  url?: string;
  snippet?: string;
  content?: string;
  source_type?: string;
  retrieved_via?: string | null;
  matched_entities?: string[];
  locator?: Omit<RawCitation, 'locator'> | null;
}

interface SourceGroup {
  sourceId?: string;
  sourceTitle: string;
  sourceType: ReferencedSourceType;
  origin: SourceOrigin;
  matchedEntities: string[];
  snippets: Set<string>;
  url?: string;
  indices: Set<number>;
}

function buildGroupKey(sourceId: string | null | undefined, url: string | undefined, title: string): string {
  if (sourceId) return `id:${sourceId}`;
  if (url) return `url:${url.toLowerCase().trim()}`;
  return `title:${title.toLowerCase().trim()}`;
}

function detectSourceType(rawType: string, lowTitle: string, lowUrl: string): ReferencedSourceType {
  if (rawType === 'graph' || lowTitle.includes('knowledge graph') || lowTitle.startsWith('graph:')) {
    return 'graph';
  }
  if (rawType === 'youtube' || lowTitle.includes('youtube') || lowUrl.includes('youtube') || lowUrl.includes('youtu.be')) {
    return 'youtube';
  }
  if (DOCUMENT_TYPES.has(rawType) || DOCUMENT_EXTENSIONS.some((ext) => lowTitle.endsWith(ext))) {
    return 'document';
  }
  return 'web';
}

function detectSourceOrigin(type: ReferencedSourceType): SourceOrigin {
  return type === 'graph' ? 'graph' : 'library';
}

function createSourceGroup(
  c: RawCitation,
  sourceId: string | null | undefined,
  title: string,
  url: string | undefined,
): SourceGroup {
  const rawType = (c.source_type || c.locator?.source_type || '').toLowerCase();
  const detectedType = detectSourceType(rawType, title.toLowerCase(), (url || '').toLowerCase());
  const origin = detectSourceOrigin(detectedType);
  const sourceType: ReferencedSourceType =
    origin === 'library' && detectedType === 'web' ? 'document' : detectedType;

  return {
    sourceId: sourceId ? String(sourceId) : undefined,
    sourceTitle: title,
    sourceType,
    origin,
    matchedEntities: c.matched_entities ?? c.locator?.matched_entities ?? [],
    snippets: new Set<string>(),
    url: url || undefined,
    indices: new Set<number>(),
  };
}

function addCitationToGroups(sourceGroups: Map<string, SourceGroup>, c: RawCitation, index: number): void {
  const sourceId = c.source_id || c.sourceId || c.locator?.source_id;
  const fallbackTitle = c.citation_index ? `Source ${c.citation_index}` : `Source ${index + 1}`;
  const title = (c.source_title || c.locator?.source_title || c.title || fallbackTitle).trim();
  const url = c.canonical_uri || c.url || c.locator?.canonical_uri || c.locator?.url;
  const snippet = c.snippet || c.locator?.snippet || c.content;
  const citationIdx = c.citation_index ?? (index + 1);
  const groupKey = buildGroupKey(sourceId, url, title);

  let group = sourceGroups.get(groupKey);
  if (!group) {
    group = createSourceGroup(c, sourceId, title, url);
    sourceGroups.set(groupKey, group);
  }

  if (snippet && typeof snippet === 'string' && snippet.trim()) {
    group.snippets.add(snippet.trim());
  }
  if (typeof citationIdx === 'number') {
    group.indices.add(citationIdx);
  }
}

function toReferencedSourceItem(
  key: string,
  group: SourceGroup,
  hasNumericalCitations: boolean,
  citedIndices: Set<number>,
  lowMarkdown: string,
): ReferencedSourceItem | null {
  const isCitedByIndex =
    hasNumericalCitations &&
    Array.from(group.indices).some((idx) => citedIndices.has(idx));
  const isCitedByTitle =
    group.sourceTitle.length > 4 && lowMarkdown.includes(group.sourceTitle.toLowerCase());

  // An item is kept if:
  // a) No explicit numerical citations were used in markdown (so all provided unique context sources grounded it)
  // b) OR it was specifically cited by number [X]
  // c) OR its title was explicitly mentioned in the text
  if (hasNumericalCitations && !isCitedByIndex && !isCitedByTitle) {
    return null;
  }

  const citationIndices = Array.from(group.indices).sort((a, b) => a - b);
  const citedGroupIndices = hasNumericalCitations
    ? citationIndices.filter((idx) => citedIndices.has(idx))
    : [];
  const displayIndex = citedGroupIndices[0] ?? citationIndices[0] ?? 0;

  return {
    key,
    sourceId: group.sourceId,
    sourceTitle: group.sourceTitle,
    displayIndex,
    citationIndices,
    sourceType: group.sourceType,
    origin: group.origin,
    matchedEntities: group.matchedEntities,
    snippets: Array.from(group.snippets),
    url: group.url,
    isExplicitlyCited: isCitedByIndex || isCitedByTitle,
  };
}

export function resolveReferencedSources(
  citations: RawCitation[] = [],
  markdown: string = ''
): ReferencedSourceItem[] {
  if (!citations || !Array.isArray(citations) || citations.length === 0) {
    return [];
  }

  // 1. Extract citation numbers from markdown [1], [2], etc.
  const parsed = extractCitationsFromMarkdown(markdown || '');
  const citedIndices = new Set(parsed.map((p) => p.index));
  const hasNumericalCitations = citedIndices.size > 0;
  const lowMarkdown = (markdown || '').toLowerCase();

  // 2. Map & group citations by unique source
  const sourceGroups = new Map<string, SourceGroup>();
  for (let i = 0; i < citations.length; i++) {
    const c = citations[i];
    if (c) addCitationToGroups(sourceGroups, c, i);
  }

  // 3. Determine actual referenced sources
  const items: ReferencedSourceItem[] = [];
  for (const [key, group] of sourceGroups.entries()) {
    const item = toReferencedSourceItem(key, group, hasNumericalCitations, citedIndices, lowMarkdown);
    if (item) items.push(item);
  }

  // 4. Keep the numbers the answer text uses so "[3]" in the prose matches chip [3];
  //    only sources without an index get the next free number.
  let next = Math.max(0, ...items.map((i) => i.displayIndex)) + 1;
  return items
    .map((item) => (item.displayIndex > 0 ? item : { ...item, displayIndex: next++ }))
    .sort((a, b) => a.displayIndex - b.displayIndex);
}

/** One-line summary of what grounded an answer, e.g. "2 library sources · knowledge graph". */
export function summarizeGrounding(refs: ReferencedSourceItem[]): string {
  const library = refs.filter((r) => r.origin === 'library').length;
  const graph = refs.some((r) => r.origin === 'graph');
  const parts: string[] = [];
  if (library) parts.push(`${library} library source${library === 1 ? '' : 's'}`);
  if (graph) parts.push('knowledge graph');
  return parts.join(' · ');
}
