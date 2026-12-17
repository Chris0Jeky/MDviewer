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
