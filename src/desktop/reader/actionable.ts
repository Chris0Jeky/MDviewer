import type { Token } from "markdown-it";
import { codeSpans, type ActionableDocument } from "../../render/actionable";

type TokenConstructor = new (type: string, tag: string, nesting: -1 | 0 | 1) => Token;

/** Whether a line-start text token begins `key::` followed by its one space, a tab or the line end. */
function startsFieldLine(content: string, key: string): boolean {
  if (!content.startsWith(`${key}::`)) return false;
  const next = content[key.length + 2];
  return next === undefined || next === " " || next === "\t";
}

/**
 * Reader-only field rendering (static in A1): on each `key:: value` line the key becomes a
 * label and the value stays rendered Markdown; a paragraph's field lines break onto lines of
 * their own. Works on the parsed tokens before rendering, so the source map is untouched.
 *
 * The field lines come from the parser's controls by their exact 1-based source line, not by
 * matching rendered text: a decoded entity (`owner&#58;&#58;`) is not a field, and a multi-line
 * code span or inline HTML hides source lines inside one child, so the line counter adds their
 * source line feeds (#254). Each inline token counts from its own `map`, because footnote
 * tokens can be reordered out of source order.
 */
export function markFields(tokens: Token[], actionable: ActionableDocument, TokenCtor: TokenConstructor): void {
  const fields = new Map(actionable.controls.filter(control => control.kind === "field")
    .map(control => [control.line - 1, control.key]));
  if (!fields.size) return;
  for (const token of tokens) {
    if (token.type !== "inline" || !token.map || !token.children) continue;
    const start = token.map[0]!;
    const end = token.map[1]!;
    let relevant = false;
    for (let at = start; at < end; at++) if (fields.has(at)) { relevant = true; break; }
    if (!relevant) continue;
    let line = start;
    let sourceAt = 0;
    let atLineStart = true;
    let open = false;
    const children: Token[] = [];
    const html = (content: string): Token => Object.assign(new TokenCtor("html_inline", "", 0), { content });
    const spans = codeSpans(token.content);
    let spanAt = 0;
    for (const child of token.children) {
      const key = atLineStart ? fields.get(line) : undefined;
      if (key !== undefined && child.type === "text" && startsFieldLine(child.content, key)) {
        // The value is wrapped so the reader can edit it in place (A3).
        children.push(html(`<span class="am-field" data-am-line="${line + 1}"><span class="am-field-key">${key}</span><span class="am-field-value">`));
        open = true;
        child.content = child.content.slice(key.length + 2).replace(/^[ \t]/, "");
      }
      atLineStart = false;
      if (child.type === "softbreak" || child.type === "hardbreak") {
        const wasOpen = open;
        if (open) { children.push(html("</span></span>")); open = false; }
        // A field line keeps its own line, before and after.
        if (child.type === "softbreak" && (wasOpen || fields.has(line) || fields.has(line + 1))) {
          children.push(new TokenCtor("hardbreak", "br", 0));
        } else children.push(child);
        const newline = token.content.indexOf("\n", sourceAt);
        if (newline >= 0) sourceAt = newline + 1;
        line += 1;
        atLineStart = true;
        continue;
      }
      if (child.type === "code_inline") {
        while (
          spanAt < spans.length &&
          (spans[spanAt]!.start < sourceAt || spans[spanAt]!.markup !== child.markup || spans[spanAt]!.text !== child.content)
        ) spanAt++;
        if (spanAt < spans.length) {
          line += spans[spanAt]!.newlines;
          sourceAt = spans[spanAt]!.end;
          spanAt += 1;
        }
      } else if (child.type === "html_inline" || child.type === "image" || child.type === "math_inline" || child.type === "math_block") {
        // Only tokens whose content is a raw source slice can advance source lines here: a
        // decoded entity in a text token (`&#10;`) contains a newline the source does not.
        if (child.content) {
          const found = token.content.indexOf(child.content, sourceAt);
          if (found >= 0) sourceAt = found + child.content.length;
        }
        line += (child.content.match(/\n/g) ?? []).length;
      }
      children.push(child);
    }
    if (open) children.push(html("</span></span>"));
    token.children = children;
  }
}

/** The static chip row for front matter keys with `.options` (A1: not interactive yet). */
export function chipRow(actionable: ActionableDocument): HTMLElement | null {
  const chips = actionable.controls.filter(control => control.kind === "chip");
  if (!chips.length) return null;
  const row = document.createElement("div");
  row.className = "am-chips";
  for (const chip of chips) {
    const element = document.createElement("span");
    element.className = chip.options.includes(chip.value) ? "am-chip" : "am-chip am-off";
    element.dataset.src = `${chip.line}-${chip.line}`;
    const key = document.createElement("span");
    key.className = "am-chip-key";
    key.textContent = chip.key;
    const value = document.createElement("span");
    value.className = "am-chip-value";
    value.textContent = chip.value || "—";
    element.append(key, value);
    if (!chip.options.includes(chip.value)) element.title = `Not one of: ${chip.options.join(", ")}`;
    row.append(element);
  }
  return row;
}
