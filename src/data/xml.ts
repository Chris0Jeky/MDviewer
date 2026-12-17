import { cellText, fence } from "./escape";
import { count, type Lens } from "./lens";
import type { Problem, Readable, ReadableOptions } from "./types";

/**
 * An XML file as a readable tree (READABLE_DATA.md, D7). A small pure linear parser (no DOM,
 * no dependency) reads elements, attributes, namespaces (prefixes and `xmlns` declarations are
 * kept as written), text, CDATA, comments and processing instructions. The view is a nested
 * bullet outline: each element shows its tag and attributes, inline text when it has only text,
 * a blockquote for multi-line text, and its children beneath it. Comments and other processing
 * instructions stay visible; the XML declaration and DOCTYPE are not content (the DOCTYPE is
 * counted in the overview). Every name, attribute value and text fragment is escaped with the
 * same `cellText` as every other data value, so data cannot create Markdown or HTML structure.
 *
 * The value budget (`maxValues`, default 20,000; elements, attributes, text fragments, comments
 * and instructions each count once) bounds the whole tree. Past 23 nested levels the remaining
 * subtree is shown as one fenced XML block so the Markdown renderer's list nesting limit is
 * never reached. Invalid input reports the first problem with line and column, then the raw
 * text, like JSON/TOML/YAML.
 */

type XmlChild = XElement | XText | XComment | XPi;

interface XAttr { name: string; value: string }

interface XElement {
  kind: "element";
  name: string;
  attrs: XAttr[];
  children: XmlChild[];
  start: number;
  end: number;
  count: number;
}

interface XText { kind: "text"; raw: string; display: string }
interface XComment { kind: "comment"; text: string }
interface XPi { kind: "pi"; target: string; data: string }

type XmlMisc = XComment | XPi;

interface Parsed {
  root: XElement;
  comments: number;
  instructions: number;
  doctypes: number;
  before: XmlMisc[];
  after: XmlMisc[];
}

class ParseError extends Error {
  constructor(message: string, readonly index: number) {
    super(message);
  }
}

const XML_SPACE = (code: number): boolean => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
// XML whitespace is only space, tab, CR and LF; other Unicode spaces (NBSP, em space) are content.
const XML_ONLY_SPACE = (value: string): boolean => {
  for (let index = 0; index < value.length; index++) if (!XML_SPACE(value.charCodeAt(index))) return false;
  return true;
};
// Index-based so a long internal whitespace run never retries a trailing anchored regex at every position.
function trimXml(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && XML_SPACE(value.charCodeAt(start))) start++;
  while (end > start && XML_SPACE(value.charCodeAt(end - 1))) end--;
  return value.slice(start, end);
}
const collapseXml = (value: string): string => value.replace(/[ \t\r\n]+/g, " ");
// Names are kept as written (namespaces use colons): ASCII letters, `_`, `:` or any non-ASCII
// start; letters, digits, `-`, `.`, `_`, `:` or non-ASCII after that. Lenient on Unicode.
const nameStart = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 58 || code >= 0x80;
const nameChar = (code: number): boolean =>
  nameStart(code) || (code >= 48 && code <= 57) || code === 45 || code === 46;

/** End index of the XML name starting at `start`, or -1 when none starts there. */
function parseName(source: string, start: number, limit: number): number {
  if (start >= limit || !nameStart(source.charCodeAt(start))) return -1;
  let index = start + 1;
  while (index < limit && nameChar(source.charCodeAt(index))) index++;
  return index;
}

const PREDEFINED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

// XML allows Unicode spaces (NBSP, em space, ideographic space) and JS treats line/paragraph
// separators and the BOM as trim/line-break whitespace; Markdown, HTML and the output's
// trailing trim would collapse or drop them, so keep them as entities.
const UNICODE_SPACE = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u2028\u2029\ufeff]/g;
function xmlCell(text: string): string {
  return cellText(text).replace(UNICODE_SPACE, char => `&#${char.codePointAt(0)};`);
}

function validXmlChar(code: number): boolean {
  return code === 0x9 || code === 0xa || code === 0xd
    || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff);
}

/**
 * Decode predefined and numeric character references. Unknown named entities (`&name;`) are
 * kept literally, as a DTD may declare them; a malformed reference is an error. In attribute
 * values literal tab/newline become a space (XML attribute normalization).
 */
function decodeReferences(raw: string, base: number, attribute: boolean): string {
  if (raw.indexOf("&") < 0) return attribute ? raw.replace(/[\t\n\r]/g, " ") : raw;
  let out = "";
  let index = 0;
  while (index < raw.length) {
    const char = raw.charAt(index);
    if (char !== "&") {
      out += attribute && (char === "\t" || char === "\n" || char === "\r") ? " " : char;
      index++;
      continue;
    }
    if (raw.charAt(index + 1) === "#") {
      let j = index + 2;
      const hex = raw.charAt(j) === "x" || raw.charAt(j) === "X";
      if (hex) j++;
      const digitsStart = j;
      if (hex) {
        while (j < raw.length && /[0-9A-Fa-f]/.test(raw.charAt(j))) j++;
      } else {
        while (j < raw.length && raw.charCodeAt(j) >= 48 && raw.charCodeAt(j) <= 57) j++;
      }
      if (j === digitsStart || raw.charAt(j) !== ";") throw new ParseError("Malformed character reference.", base + index);
      const code = Number.parseInt(raw.slice(digitsStart, j), hex ? 16 : 10);
      if (!validXmlChar(code)) throw new ParseError(`Invalid character reference &${raw.slice(index + 1, j)};.`, base + index);
      out += String.fromCodePoint(code);
      index = j + 1;
      continue;
    }
    let j = index + 1;
    if (j < raw.length && nameStart(raw.charCodeAt(j))) {
      j++;
      while (j < raw.length && nameChar(raw.charCodeAt(j))) j++;
      if (raw.charAt(j) === ";") {
        const name = raw.slice(index + 1, j);
        const known = Object.hasOwn(PREDEFINED, name) ? PREDEFINED[name] : undefined;
        out += known ?? `&${name};`;
        index = j + 1;
        continue;
      }
    }
    throw new ParseError("Malformed entity reference; write &amp; for a literal \"&\".", base + index);
  }
  return out;
}

function parseXml(source: string): Parsed {
  const n = source.length;
  let i = 0;
  let root: XElement | null = null;
  let rootClosed = false;
  let comments = 0;
  let instructions = 0;
  let doctypes = 0;
  const before: XmlMisc[] = [];
  const after: XmlMisc[] = [];
  const stack: XElement[] = [];

  // XML 1.0 Char: raw control characters, unpaired surrogates and U+FFFE/U+FFFF are not
  // well-formed anywhere in the document, including text, attributes, comments and CDATA.
  for (let at = 0; at < n;) {
    const code = source.codePointAt(at)!;
    if (!validXmlChar(code)) {
      throw new ParseError(`Invalid XML character U+${code.toString(16).toUpperCase().padStart(4, "0")}.`, at);
    }
    at += code > 0xffff ? 2 : 1;
  }

  const appendText = (decoded: string): void => {
    const parent = stack[stack.length - 1];
    if (!parent) return;
    const last = parent.children[parent.children.length - 1];
    if (last?.kind === "text") last.raw += decoded;
    else parent.children.push({ kind: "text", raw: decoded, display: "" });
  };

  while (i < n) {
    if (source.charAt(i) !== "<") {
      let next = source.indexOf("<", i);
      if (next < 0) next = n;
      const raw = source.slice(i, next);
      if (!stack.length) {
        const m = /[^ \t\r\n]/.exec(raw);
        if (m) {
          if (rootClosed) throw new ParseError("Content after the root element.", i + m.index);
          throw new ParseError("Text before the root element.", i + m.index);
        }
      } else {
        const literalEnd = raw.indexOf("]]>");
        if (literalEnd >= 0) {
          throw new ParseError("Character data cannot contain \"]]>\"; write &gt; instead.", i + literalEnd);
        }
        appendText(decodeReferences(raw, i, false));
      }
      i = next;
      continue;
    }
    if (source.startsWith("<!--", i)) {
      const end = source.indexOf("-->", i + 4);
      if (end < 0) throw new ParseError("Unterminated comment.", i);
      const body = source.slice(i + 4, end);
      if (body.includes("--") || body.endsWith("-")) {
        throw new ParseError("XML comments cannot contain \"--\" or end with \"-\".", i);
      }
      comments++;
      const parent = stack[stack.length - 1];
      const comment: XComment = { kind: "comment", text: body };
      if (parent) parent.children.push(comment);
      else (rootClosed ? after : before).push(comment);
      i = end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", i)) {
      if (!stack.length) throw new ParseError("CDATA section outside the root element.", i);
      const end = source.indexOf("]]>", i + 9);
      if (end < 0) throw new ParseError("Unterminated CDATA section.", i);
      appendText(source.slice(i + 9, end));
      i = end + 3;
      continue;
    }
    if (source.startsWith("<?", i)) {
      const end = source.indexOf("?>", i + 2);
      if (end < 0) throw new ParseError("Unterminated processing instruction.", i);
      const nameEnd = parseName(source, i + 2, end);
      if (nameEnd < 0) throw new ParseError("Processing instruction is missing a target name.", i);
      const target = source.slice(i + 2, nameEnd);
      const data = trimXml(source.slice(nameEnd, end));
      if (target === "xml") {
        if (i !== 0) throw new ParseError("The XML declaration must be at the start of the document.", i);
      } else if (target.toLowerCase() === "xml") {
        throw new ParseError("Processing instruction target \"XML\" is reserved.", i);
      } else {
        instructions++;
        const parent = stack[stack.length - 1];
        const pi: XPi = { kind: "pi", target, data };
        if (parent) parent.children.push(pi);
        else (rootClosed ? after : before).push(pi);
      }
      i = end + 2;
      continue;
    }
    if (source.startsWith("<!DOCTYPE", i)) {
      if (root || stack.length) throw new ParseError("DOCTYPE must come before the root element.", i);
      if (doctypes) throw new ParseError("Only one DOCTYPE declaration is allowed.", i);
      let j = i + 9;
      let brackets = 0;
      let quote = "";
      while (j < n) {
        const char = source.charAt(j);
        if (quote) {
          if (char === quote) quote = "";
          j++;
          continue;
        }
        // Comments and processing instructions inside the internal subset may hold quotes and "]".
        if (source.startsWith("<!--", j)) {
          const end = source.indexOf("-->", j + 4);
          if (end < 0) throw new ParseError("Unterminated comment.", j);
          j = end + 3;
          continue;
        }
        if (source.startsWith("<?", j)) {
          const end = source.indexOf("?>", j + 2);
          if (end < 0) throw new ParseError("Unterminated processing instruction.", j);
          j = end + 2;
          continue;
        }
        if (char === '"' || char === "'") {
          quote = char;
        } else if (char === "[") {
          brackets++;
        } else if (char === "]" && brackets > 0) {
          brackets--;
        } else if (char === ">" && brackets === 0) {
          break;
        }
        j++;
      }
      if (j >= n) throw new ParseError("Unterminated DOCTYPE declaration.", i);
      doctypes++;
      i = j + 1;
      continue;
    }
    if (source.startsWith("</", i)) {
      const nameEnd = parseName(source, i + 2, n);
      if (nameEnd < 0) throw new ParseError("Closing tag is missing an element name.", i + 2);
      const name = source.slice(i + 2, nameEnd);
      let j = nameEnd;
      while (j < n && XML_SPACE(source.charCodeAt(j))) j++;
      if (source.charAt(j) !== ">") throw new ParseError(`Closing tag </${name}> is not terminated by ">".`, j);
      j++;
      const open = stack.pop();
      if (!open) throw new ParseError(`Closing tag </${name}> has no matching opening tag.`, i);
      if (open.name !== name) throw new ParseError(`Closing tag </${name}> does not match <${open.name}>.`, i);
      open.end = j;
      if (!stack.length) rootClosed = true;
      i = j;
      continue;
    }
    if (source.startsWith("<!", i)) throw new ParseError("Unsupported declaration.", i);
    if (rootClosed || (root && !stack.length)) throw new ParseError("Only one root element is allowed.", i);
    const nameEnd = parseName(source, i + 1, n);
    if (nameEnd < 0) throw new ParseError("Expected an element name after \"<\".", i + 1);
    const name = source.slice(i + 1, nameEnd);
    let j = nameEnd;
    const attrs: XAttr[] = [];
    const seen = new Set<string>();
    let selfClosing = false;
    let ended = false;
    while (j < n) {
      let spaced = false;
      while (j < n && XML_SPACE(source.charCodeAt(j))) { j++; spaced = true; }
      const char = source.charAt(j);
      if (char === ">") { j++; ended = true; break; }
      if (char === "/") {
        if (source.charAt(j + 1) !== ">") throw new ParseError("Expected \">\" after \"/\" in a start tag.", j + 1);
        j += 2;
        selfClosing = true;
        ended = true;
        break;
      }
      if (!char) throw new ParseError(`Start tag <${name}> is not closed.`, j);
      if (!spaced) throw new ParseError(`Attributes in <${name}> must be separated by whitespace.`, j);
      const attrStart = j;
      const attrEnd = parseName(source, j, n);
      if (attrEnd < 0) throw new ParseError(`Invalid attribute name in <${name}>.`, j);
      const attrName = source.slice(j, attrEnd);
      j = attrEnd;
      while (j < n && XML_SPACE(source.charCodeAt(j))) j++;
      if (source.charAt(j) !== "=") throw new ParseError(`Attribute "${attrName}" is missing "=" and a value.`, j);
      j++;
      while (j < n && XML_SPACE(source.charCodeAt(j))) j++;
      const quote = source.charAt(j);
      if (quote !== '"' && quote !== "'") throw new ParseError(`Attribute "${attrName}" must have a quoted value.`, j);
      const valueStart = j + 1;
      const valueEnd = source.indexOf(quote, valueStart);
      if (valueEnd < 0) throw new ParseError(`Attribute "${attrName}" has an unterminated value.`, valueStart - 1);
      const rawValue = source.slice(valueStart, valueEnd);
      const unescaped = rawValue.indexOf("<");
      if (unescaped >= 0) {
        throw new ParseError(`Attribute "${attrName}" value contains an unescaped "<"; write &lt; instead.`, valueStart + unescaped);
      }
      if (seen.has(attrName)) throw new ParseError(`Attribute "${attrName}" appears more than once on <${name}>.`, attrStart);
      seen.add(attrName);
      const value = decodeReferences(rawValue, valueStart, true);
      attrs.push({ name: attrName, value });
      j = valueEnd + 1;
    }
    if (!ended) throw new ParseError(`Start tag <${name}> is not closed.`, i);
    const element: XElement = { kind: "element", name, attrs, children: [], start: i, end: j, count: 0 };
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(element);
    else root = element;
    if (selfClosing) {
      if (!stack.length) rootClosed = true;
    } else {
      stack.push(element);
    }
    i = j;
  }
  if (stack.length) {
    const open = stack[stack.length - 1]!;
    throw new ParseError(`Element <${open.name}> is not closed.`, open.start);
  }
  if (!root) throw new ParseError("This file has no root element.", 0);
  return { root, comments, instructions, doctypes, before, after };
}

function locate(source: string, index: number): { line: number; column: number } {
  const end = Math.min(Math.max(index, 0), source.length);
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < end; i++) {
    if (source.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: end - lineStart + 1 };
}

/** Trim outer blank lines and common indentation; whitespace-only text is not shown. */
function cleanText(raw: string): string {
  if (raw.indexOf("\n") < 0) return trimXml(raw);
  const lines = raw.split("\n");
  let start = 0;
  let end = lines.length;
  while (start < end && XML_ONLY_SPACE(lines[start]!)) start++;
  while (end > start && XML_ONLY_SPACE(lines[end - 1]!)) end--;
  if (start >= end) return "";
  let prefix: string | null = null;
  for (let k = start; k < end; k++) {
    const line = lines[k]!;
    if (XML_ONLY_SPACE(line)) continue;
    const lead = /^[ \t]*/.exec(line)![0];
    if (prefix === null) {
      prefix = lead;
    } else {
      let same = 0;
      const max = Math.min(prefix.length, lead.length);
      while (same < max && prefix.charAt(same) === lead.charAt(same)) same++;
      prefix = prefix.slice(0, same);
    }
  }
  const cut = prefix ?? "";
  const out: string[] = [];
  for (let k = start; k < end; k++) {
    const line = lines[k]!;
    out.push(XML_ONLY_SPACE(line) ? "" : line.startsWith(cut) ? line.slice(cut.length) : line.replace(/^[ \t]*/, ""));
  }
  return trimXml(out.join("\n"));
}

/** Headings give way to lists here; 23 nested list levels stay below renderer nesting limits. */
const MAX_DEPTH = 23;

export function xmlView(text: string, size: string, lens: Lens, _options: ReadableOptions): Readable {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let parsed: Parsed;
  try {
    parsed = parseXml(source);
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    const { line, column } = locate(source, error.index);
    const problem: Problem = { message: error.message, line, column };
    lens.line(`XML · ${size} · invalid document`);
    lens.line();
    lens.line(`Line ${line}, column ${column}: ${xmlCell(error.message)}`);
    lens.line();
    lens.line(fence(text));
    return { markdown: lens.finish(), problems: [problem], truncated: false, map: lens.map };
  }

  // Count every value and clean every text fragment in one iterative pass (no recursion limit).
  let elements = 0;
  let attributes = 0;
  let namespaces = 0;
  const frames: { element: XElement; next: number }[] = [{ element: parsed.root, next: 0 }];
  while (frames.length) {
    const frame = frames[frames.length - 1]!;
    const element = frame.element;
    if (frame.next === 0) {
      elements++;
      attributes += element.attrs.length;
      for (const attr of element.attrs) if (attr.name === "xmlns" || attr.name.startsWith("xmlns:")) namespaces++;
    }
    if (frame.next < element.children.length) {
      const child = element.children[frame.next++]!;
      if (child.kind === "element") frames.push({ element: child, next: 0 });
      else if (child.kind === "text") child.display = cleanText(child.raw);
    } else {
      frames.pop();
      let total = 1 + element.attrs.length;
      for (const child of element.children) {
        total += child.kind === "element" ? child.count : child.kind === "text" ? (child.display ? 1 : 0) : 1;
      }
      element.count = total;
    }
  }

  const facts = [`XML · ${size}`, count(elements, "element"), count(attributes, "attribute")];
  if (namespaces) facts.push(count(namespaces, "namespace"));
  if (parsed.comments) facts.push(count(parsed.comments, "comment"));
  if (parsed.instructions) facts.push(count(parsed.instructions, "processing instruction"));
  if (parsed.doctypes) facts.push(count(parsed.doctypes, "DOCTYPE"));
  lens.line(facts.join(" · "));
  lens.line();
  lens.total = parsed.root.count + parsed.before.length + parsed.after.length;

  const renderMisc = (node: XmlMisc, indent: string, path: string): void => {
    if (node.kind === "comment") {
      const body = trimXml(collapseXml(node.text));
      lens.line(`${indent}- ${xmlCell(body ? `<!-- ${body} -->` : "<!---->")}`, path);
    } else {
      const body = node.data ? ` ${trimXml(collapseXml(node.data))}` : "";
      lens.line(`${indent}- ${xmlCell(`<?${node.target}${body}?>`)}`, path);
    }
  };

  const renderElement = (element: XElement, path: string, indent: string, depth: number): boolean => {
    if (depth >= MAX_DEPTH) {
      if (!lens.take(element.count)) return false;
      const raw = fence(source.slice(element.start, element.end), "xml").split("\n");
      for (const line of raw) lens.line(indent + line, path);
      lens.line();
      return true;
    }
    let structural = false;
    const texts: XText[] = [];
    for (const child of element.children) {
      if (child.kind === "text") {
        if (child.display) texts.push(child);
      } else {
        structural = true;
      }
    }
    const head = `- **${xmlCell(`<${element.name}>`)}**${element.attrs.map(attr =>
      ` ${xmlCell(attr.name)}="${xmlCell(collapseXml(attr.value))}"`).join("")}`;
    if (!structural) {
      if (!lens.take(1 + element.attrs.length + texts.length)) return false;
      const display = texts[0]?.display;
      if (!display) {
        lens.line(`${indent}${head}`, path);
      } else if (!display.includes("\n")) {
        lens.line(`${indent}${head} — ${xmlCell(display)}`, path);
      } else {
        lens.line(`${indent}${head}`, path);
        for (const line of display.split("\n")) lens.line(line ? `${indent}  > ${xmlCell(line)}` : `${indent}  >`, path);
        lens.line();
      }
      return true;
    }
    if (!lens.take(1 + element.attrs.length)) return false;
    lens.line(`${indent}${head}`, path);
    const childIndent = `${indent}  `;
    const siblingCounts = new Map<string, number>();
    for (const child of element.children) {
      if (child.kind === "text") {
        if (!child.display) continue;
        if (!lens.take(1)) return false;
        lens.line(`${childIndent}- ${xmlCell(child.display)}`, path);
      } else if (child.kind === "comment") {
        if (!lens.take(1)) return false;
        const body = trimXml(collapseXml(child.text));
        lens.line(`${childIndent}- ${xmlCell(body ? `<!-- ${body} -->` : "<!---->")}`, path);
      } else if (child.kind === "pi") {
        if (!lens.take(1)) return false;
        const body = child.data ? ` ${trimXml(collapseXml(child.data))}` : "";
        lens.line(`${childIndent}- ${xmlCell(`<?${child.target}${body}?>`)}`, path);
      } else {
        const occurrence = (siblingCounts.get(child.name) ?? 0) + 1;
        siblingCounts.set(child.name, occurrence);
        if (!renderElement(child, `${path}/${child.name}[${occurrence}]`, childIndent, depth + 1)) return false;
      }
    }
    return true;
  };

  let stopped = false;
  for (const node of parsed.before) {
    if (!lens.take(1)) { stopped = true; break; }
    renderMisc(node, "", `/${node.kind}`);
  }
  if (!stopped && renderElement(parsed.root, `/${parsed.root.name}`, "", 0)) {
    for (const node of parsed.after) {
      if (!lens.take(1)) break;
      renderMisc(node, "", `/${node.kind}`);
    }
  }
  lens.line();
  if (lens.truncated) lens.line(`Showing ${lens.shown.toLocaleString("en-US")} of ${lens.total.toLocaleString("en-US")} values.`);
  return { markdown: lens.finish(), problems: [], truncated: lens.truncated, map: lens.map };
}
