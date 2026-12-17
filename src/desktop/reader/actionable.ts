import type { Token } from "markdown-it";
import type { ActionableDocument, Control } from "../../render/actionable";

type TokenConstructor = new (type: string, tag: string, nesting: -1 | 0 | 1) => Token;
type Field = Extract<Control, { kind: "field" }>;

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
 * Field lines come from the parser's controls, not from counting breaks in the token stream:
 * a multi-line code span or inline HTML is one child, so its hidden newlines would otherwise
 * shift every later field line onto the wrong label or lose it (#254).
 */
export function markFields(tokens: Token[], actionable: ActionableDocument, TokenCtor: TokenConstructor): void {
  const fields = actionable.controls.filter((control): control is Field => control.kind === "field");
  if (!fields.length) return;
  let cursor = 0;
  for (const token of tokens) {
    if (token.type !== "inline" || !token.map || !token.children) continue;
    const start = token.map[0]!;
    const end = token.map[1]!;
    while (cursor < fields.length && fields[cursor]!.line - 1 < start) cursor++;
    let at = cursor;
    const nextField = (): Field | undefined => {
      const control = fields[at];
      return control && control.line - 1 < end ? control : undefined;
    };
    let atLineStart = true;
    let open = false;
    const children: Token[] = [];
    const html = (content: string): Token => Object.assign(new TokenCtor("html_inline", "", 0), { content });
    const source = token.children;
    for (let index = 0; index < source.length; index++) {
      const child = source[index]!;
      const control = atLineStart ? nextField() : undefined;
      if (control && child.type === "text" && startsFieldLine(child.content, control.key)) {
        // The value is wrapped so the reader can edit it in place (A3).
        children.push(html(`<span class="am-field" data-am-line="${control.line}"><span class="am-field-key">${control.key}</span><span class="am-field-value">`));
        open = true;
        child.content = child.content.slice(control.key.length + 2).replace(/^[ \t]/, "");
        at += 1;
      }
      atLineStart = false;
      if (child.type === "softbreak" || child.type === "hardbreak") {
        const wasOpen = open;
        if (open) { children.push(html("</span></span>")); open = false; }
        // A field line keeps its own line, before and after. The next field control is on the
        // next line only when the child after the break starts that line's `key::`.
        const following = source[index + 1];
        const next = following?.type === "text" ? nextField() : undefined;
        const beforeField = !!next && startsFieldLine(following!.content, next.key);
        if (child.type === "softbreak" && (wasOpen || beforeField)) {
          children.push(new TokenCtor("hardbreak", "br", 0));
        } else children.push(child);
        atLineStart = true;
        continue;
      }
      children.push(child);
    }
    if (open) children.push(html("</span></span>"));
    token.children = children;
    cursor = at;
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
