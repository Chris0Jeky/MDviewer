/**
 * Logical lines for text-shaped readable kinds: CRLF, CR and LF all end a line, and a final
 * line break ends the last line instead of starting an empty one. An empty text has no lines.
 */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Count all logical lines but retain only the displayed prefix; a large omitted suffix never
 * becomes an array of strings. As with splitLines, a trailing delimiter ends the last line.
 * The plain-text format historically reports one empty line; source code reports zero.
 * max is the nonnegative integer returned by budget().
 */
export function linePrefix(text: string, max: number, emptyLines: 0 | 1): { total: number; shown: number; text: string } {
  let total = 0, start = 0, prefixEnd = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch !== 10 && ch !== 13) continue;
    total++;
    if (total <= max) prefixEnd = i;
    if (ch === 13 && text.charCodeAt(i + 1) === 10) i++; // one CRLF delimiter
    start = i + 1;
  }
  if (start < text.length) {
    total++;
    if (total <= max) prefixEnd = text.length;
  }
  if (text.length === 0) total = emptyLines;
  return { total, shown: Math.min(total, max), text: text.slice(0, prefixEnd).replace(/\r\n?/g, "\n") };
}
