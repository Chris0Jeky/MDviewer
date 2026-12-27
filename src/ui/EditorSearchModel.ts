/** UTF-16 offsets match the native textarea selection API. */
export interface SourceMatch { start: number; end: number }
export interface SearchResults { matches: SourceMatch[]; limited: boolean }
export const MAX_SEARCH_MATCHES = 10_000;
export const MAX_SEARCH_QUERY_CHARS = 2_000;

/** Count the future UTF-8 source without allocating the multiplied result. */
export function replacementByteLength(text: string, matches: readonly SourceMatch[], replacement: string): number {
  const encoder = new TextEncoder();
  const replacementBytes = encoder.encode(replacement).length;
  let bytes = 0;
  let last = -1;
  const append = (part: string, length = encoder.encode(part).length): void => {
    if (!part) return;
    bytes += length;
    const first = part.charCodeAt(0);
    // Two separately unpaired surrogates encode as 3+3 bytes. Joined, they are
    // one 4-byte code point, including across an empty replacement/deletion.
    if (last >= 0xd800 && last <= 0xdbff && first >= 0xdc00 && first <= 0xdfff) bytes -= 2;
    last = part.charCodeAt(part.length - 1);
  };
  let offset = 0;
  for (const match of matches) {
    append(text.slice(offset, match.start));
    append(replacement, replacementBytes);
    offset = match.end;
  }
  append(text.slice(offset));
  return bytes;
}

/**
 * Literal Unicode matching keeps offsets in the original string. Lowercasing a
 * copy would change offsets for characters such as İ. Escaping the query also
 * avoids user-supplied regular expressions and their unbounded backtracking.
 */
export function findMatches(text: string, query: string, matchCase = false): SearchResults {
  const matches: SourceMatch[] = [];
  if (!query) return { matches, limited: false };
  if (query.length > MAX_SEARCH_QUERY_CHARS) throw new RangeError("Search text is too long (maximum 2,000 characters).");
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(literal, matchCase ? "gu" : "giu");
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (matches.length === MAX_SEARCH_MATCHES) return { matches, limited: true };
    matches.push({ start: match.index, end: match.index + match[0].length });
  }
  return { matches, limited: false };
}

/** findMatches returns ordered, nonempty, non-overlapping UTF-16 ranges. */
function boundary(matches: readonly SourceMatch[], offset: number, byEnd = false): number {
  let low = 0, high = matches.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    const match = matches[mid]!;
    if (byEnd ? match.end <= offset : match.start < offset) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Index of exactly the native selection, not a partial or adjacent match. */
export function selectedMatchIndex(matches: readonly SourceMatch[], selection: SourceMatch): number {
  const at = boundary(matches, selection.start);
  const match = matches[at];
  return match?.start === selection.start && match.end === selection.end ? at : -1;
}

/** Select relative to the current native selection, wrapping at either end. */
export function nextMatch(matches: readonly SourceMatch[], selection: SourceMatch, direction: 1 | -1): number {
  if (!matches.length) return -1;
  // A nonempty selected match is already excluded by its end (forward) or start (back).
  if (direction === 1) {
    const at = boundary(matches, selection.end);
    return at === matches.length ? 0 : at;
  }
  const after = boundary(matches, selection.start, true);
  return (after || matches.length) - 1;
}

/** Where an offset in the old text lands after every match was replaced; inside a match, at its new end. */
export function offsetAfterReplacement(matches: readonly SourceMatch[], replacement: string, offset: number): number {
  let moved = offset;
  for (const match of matches) {
    if (match.start >= offset) break;
    moved += replacement.length - (Math.min(match.end, offset) - match.start);
  }
  return moved;
}

/** Results are ordered, non-overlapping ranges from findMatches. */
export function replaceMatches(text: string, matches: readonly SourceMatch[], replacement: string): string {
  if (!matches.length) return text;
  const parts: string[] = [];
  let offset = 0;
  for (const match of matches) {
    parts.push(text.slice(offset, match.start), replacement);
    offset = match.end;
  }
  parts.push(text.slice(offset));
  return parts.join("");
}
