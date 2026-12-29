import type { Token } from "markdown-it";
import { DEFAULT_SETTINGS } from "../app/settings";
import { createMarkdown } from "../render/markdown";
import { CELL_BOUNDARY, LIVE, showPlaceholders, tagEnd } from "../render/rawHtml";
import { cellText, fence } from "./escape";
import { texSpanEnd } from "../render/texBrackets";
import { parseJson, type JsonValue } from "./json";
import { budget, count, type Lens } from "./lens";
import type { Problem, Readable, ReadableOptions } from "./types";

/**
 * A Jupyter notebook (`.ipynb`) as a readable document (READABLE_DATA.md, D7). Jupyter's
 * notebook v4 (`cells`) and v3 (`worksheets[].cells`, `input`, `prompt_number`, `stream`,
 * `pyout`, `pyerr`) shapes are read with the shared source-preserving JSON parser. Markdown cells are shown as Markdown through the reader's own
 * pipeline, so the one sanitizer decides what survives, like any Markdown document. Code cells
 * become one fenced block in the notebook's language when it is one of the bundled languages,
 * labelled with the execution count; raw cells are fenced literally. Outputs are data and are
 * never executed or rendered as HTML: stream/result text, tracebacks (with terminal escape
 * sequences removed) and non-raster representations are fenced literally, Markdown outputs go the
 * way of Markdown cells, raster image outputs are embedded only when they are a valid base64 PNG,
 * JPEG, GIF or WebP under a size cap, and anything else is counted as not shown. When the text is
 * only an object's name (`<IPython.core.display.HTML object>`), the words of its HTML stand in. Every label derived from the file is escaped with
 * `cellText`, and `fence` keeps hostile content from closing a block early.
 *
 * The display budget (`maxLines`, default 20,000 content lines; `maxRecords`, default 500
 * cells) bounds the view, closes every fence it cuts and states what was shown. Invalid JSON
 * or a JSON value that is not a notebook is an invalid document: first problem with line and
 * column, then the raw text. Valid cells with a missing or unknown type are counted and listed
 * in a Problems section; a notebook with no valid cell shows the first problem and raw text.
 */

const MAX_PROBLEMS = 100;
const MAX_IMAGE_BASE64 = 2_000_000;
const MAX_LABEL = 120;

type Output =
  | { kind: "text"; label: string; text: string; language: string; path: string }
  | { kind: "image"; label: string; alt: string; mime: string; base64: string; path: string }
  | { kind: "markdown"; label: string; lines: string[]; path: string }
  | { kind: "note"; text: string; path: string };

/** An image pasted into a Markdown cell, or why it is not shown. */
type Attachment = { url: string; used?: true } | { omitted: string };

type Cell =
  | { kind: "markdown"; lines: string[]; images: Map<string, Attachment>; path: string }
  | { kind: "raw"; source: string; path: string }
  | { kind: "code"; executionCount: string | null; source: string; language: string; outputs: Output[]; path: string };

/** Known kernel/language names mapped to bundled Shiki ids; unknown names stay unhighlighted. */
const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  python: "python", python3: "python", ipython: "python", py: "python",
  javascript: "javascript", js: "javascript", node: "javascript", nodejs: "javascript",
  typescript: "typescript", ts: "typescript",
  r: "r", ir: "r",
  bash: "bash", sh: "bash", shell: "bash", zsh: "bash",
  sql: "sql", markdown: "markdown", json: "json", html: "html", css: "css",
  rust: "rust", go: "go", java: "java", c: "c", cpp: "cpp", "c++": "cpp",
  csharp: "csharp", "c#": "csharp", php: "php", ruby: "ruby", rb: "ruby",
  kotlin: "kotlin", swift: "swift", scala: "scala", powershell: "powershell",
  dockerfile: "dockerfile", toml: "toml", xml: "xml", yaml: "yaml", yml: "yaml",
  jsx: "jsx", tsx: "tsx", vue: "vue", svelte: "svelte", graphql: "graphql",
  latex: "latex", tex: "latex", terraform: "terraform", nginx: "nginx", makefile: "makefile",
};

/** Raster image MIME types the renderer allows as embedded data URLs, in display priority. */
const RASTER_IMAGES: ReadonlyArray<readonly [string, string]> = [
  ["image/png", "png"],
  ["image/jpeg", "jpeg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
];

function member(value: JsonValue | undefined, key: string): JsonValue | undefined {
  if (value?.kind !== "object") return undefined;
  // The first duplicate key wins, as in copy.ts / valueAt.
  return value.entries.find(entry => entry.key === key)?.value;
}

/** A string, or a Jupyter string array joined without a separator. */
function stringValue(value: JsonValue | undefined): string | undefined {
  if (value?.kind === "string") return value.value;
  if (value?.kind !== "array") return undefined;
  return value.items.map(item => item.kind === "string" ? item.value : "").join("");
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n|\r/g, "\n");
}

/** Lines of one block; an empty block still renders one blank line inside its fence. */
function textLines(text: string): string[] {
  return text === "" ? [""] : text.split("\n");
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") start += 1;
  while (end > start && lines[end - 1]!.trim() === "") end -= 1;
  return lines.slice(start, end);
}

function languageOf(root: JsonValue): string {
  const metadata = member(root, "metadata");
  const info = member(metadata, "language_info");
  const kernel = member(metadata, "kernelspec");
  for (const candidate of [member(info, "name"), member(kernel, "language"), member(kernel, "name")]) {
    if (candidate?.kind !== "string") continue;
    const name = candidate.value.trim().toLowerCase();
    if (Object.hasOwn(LANGUAGE_NAMES, name)) return LANGUAGE_NAMES[name]!;
  }
  return "";
}

function executionCount(value: JsonValue | undefined): string | null {
  if (value?.kind !== "number" || !/^\d{1,9}$/.test(value.raw)) return null;
  return value.raw;
}

function plainText(value: JsonValue | undefined): string {
  return value?.kind === "string" ? value.value.replace(/\r\n|\r|\n/g, " ") : "";
}

/** Compact JSON representation of an arbitrary `application/json` output value (iterative, linear). */
function jsonOutput(value: JsonValue): string {
  const out: string[] = [];
  const stack: Array<JsonValue | string> = [value];
  while (stack.length) {
    const item = stack.pop()!;
    if (typeof item === "string") {
      out.push(item);
      continue;
    }
    if (item.kind === "object") {
      out.push("{");
      stack.push("}");
      for (let index = item.entries.length - 1; index >= 0; index--) {
        const entry = item.entries[index]!;
        stack.push(entry.value);
        stack.push(`${index === 0 ? "" : ", "}${JSON.stringify(entry.key)}: `);
      }
    } else if (item.kind === "array") {
      out.push("[");
      stack.push("]");
      for (let index = item.items.length - 1; index >= 0; index--) {
        stack.push(item.items[index]!);
        if (index > 0) stack.push(", ");
      }
    } else if (item.kind === "string") {
      out.push(JSON.stringify(item.value));
    } else {
      out.push(item.raw);
    }
  }
  return out.join("");
}

function errorText(value: JsonValue | undefined): string {
  const text = value?.kind === "string" ? value.value.replace(/\r\n|\r|\n/g, " ") : "";
  return text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL)}…` : text;
}

// Terminal escape removal: CSI (including colon SGR and C1 CSI), OSC/DCS/APC/PM/SOS control
// strings, character-set and other two-byte ESC sequences. Linear in the text length.
const ESC = 0x1b;
function skipCsi(text: string, index: number): number {
  let at = index;
  while (at < text.length) {
    const code = text.charCodeAt(at);
    if (code >= 0x40 && code <= 0x7e) return at + 1;
    if (!((code >= 0x30 && code <= 0x3f) || (code >= 0x20 && code <= 0x2f))) return at;
    at++;
  }
  return at;
}
function skipControlString(text: string, index: number): number {
  let at = index;
  while (at < text.length) {
    const code = text.charCodeAt(at);
    if (code === 0x07 || code === 0x9c) return at + 1;
    if (code === ESC && text.charCodeAt(at + 1) === 0x5c) return at + 2;
    at++;
  }
  return at;
}
function skipEscape(text: string, index: number): number {
  if (index >= text.length) return index;
  const next = text.charCodeAt(index);
  if (next === 0x5b) return skipCsi(text, index + 1); // ESC [ CSI
  if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
    return skipControlString(text, index + 1); // OSC, DCS, SOS, PM, APC
  }
  let at = index;
  while (at < text.length) {
    const code = text.charCodeAt(at);
    if (code >= 0x20 && code <= 0x2f) { at++; continue; } // intermediate bytes, e.g. ESC ( B
    if (code >= 0x30 && code <= 0x7e) return at + 1; // final byte of a two-byte/character-set escape
    return at;
  }
  return at;
}
function stripTerminalEscapes(text: string): string {
  let out = "";
  let start = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    let next = -1;
    if (code === ESC) next = skipEscape(text, index + 1);
    else if (code === 0x9b) next = skipCsi(text, index + 1);
    else if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) next = skipControlString(text, index + 1);
    else if (code === 0x9c) next = index + 1;
    if (next < 0) {
      index++;
      continue;
    }
    if (index > start) out += text.slice(start, index);
    index = Math.max(next, index + 1);
    start = index;
  }
  if (start < text.length) out += text.slice(start);
  return out;
}

/**
 * Printed text as a terminal leaves it: a progress bar goes back to the start of its line (`\r`),
 * steps back (`\b`) or erases (`ESC[K`, kept as NUL past the escape removal), then writes over what
 * stood there, and nested bars go up and down between their lines (`ESC[2A` and `ESC[B`, kept as `\x012A`
 * and `\x01B`). One write per character, so it is linear however often a line is redrawn.
 */
function streamOutput(text: string): string {
  const controls = text.replaceAll("\u001b[K", "\0").replaceAll("\u001b[0K", "\0").replaceAll("\u001b[2K", "\r\0")
    // eslint-disable-next-line no-control-regex -- the terminal's own escape
    .replace(/\u001b\[(\d*[AB])/g, "\u0001$1");
  const lines: Array<string | string[]> = [""]; // characters only where something is written over
  let row = 0;
  let at = 0;
  // eslint-disable-next-line no-control-regex -- as marked above
  for (const part of stripTerminalEscapes(controls).replaceAll("\r\n", "\n").split(/(\n|\u0001\d*[AB])/)) {
    if (part === "\n") {
      row += 1;
      at = 0;
      if (row === lines.length) lines.push("");
      continue;
    }
    // eslint-disable-next-line no-control-regex -- as marked above; the program can print that character too
    if (/^\u0001\d*[AB]$/.test(part)) {
      const by = (Number(part.slice(1, -1)) || 1) * (part.endsWith("A") ? -1 : 1);
      row = Math.min(Math.max(row + by, 0), lines.length - 1);
      at = Math.min(at, lines[row]!.length); // not past the line's end, or two characters could make a long line
      continue;
    }
    if (!part) continue;
    if (lines[row] === "" && !/[\r\0\b]/.test(part)) {
      lines[row] = part;
      at = part.length;
      continue;
    }
    const line = lines[row]!;
    const shown = typeof line === "string" ? (lines[row] = Array.from(line)) : line;
    if (typeof line === "string") at = Math.min(at, shown.length);
    for (const char of part) {
      if (char === "\r") at = 0;
      else if (char === "\b") at = Math.max(0, at - 1);
      else if (char === "\0") shown.length = at;
      else shown[at++] = char;
    }
  }
  return lines.map(line => typeof line === "string" ? line : line.join("")).join("\n");
}

/** Raster content check on the decoded base64 prefix, so a wrong MIME or text payload is not embedded. */
function hasRasterSignature(mime: string, base64: string): boolean {
  let head: Uint8Array;
  try {
    const prefix = base64.slice(0, Math.min(base64.length, 24));
    const binary = atob(prefix);
    head = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) head[index] = binary.charCodeAt(index);
  } catch {
    return false;
  }
  const at = (offset: number, bytes: readonly number[]): boolean =>
    head.length >= offset + bytes.length && bytes.every((value, index) => head[offset + index] === value);
  const text = (offset: number, value: string): boolean =>
    at(offset, Array.from(value, char => char.charCodeAt(0)));
  switch (mime) {
    case "image/png":
      return at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg":
      return at(0, [0xff, 0xd8, 0xff]);
    case "image/gif":
      return text(0, "GIF87a") || text(0, "GIF89a");
    case "image/webp":
      return text(0, "RIFF") && text(8, "WEBP");
    default:
      return false;
  }
}

/** Valid, bounded base64 raster content or a reason it will not be embedded. */
function imagePayload(mime: string, raw: string): { base64: string } | { omitted: string } {
  const base64 = raw.replace(/\s+/g, "");
  if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 !== 0) return { omitted: "invalid image data" };
  if (base64.length > MAX_IMAGE_BASE64) return { omitted: "larger than 2 MB" };
  if (!hasRasterSignature(mime, base64)) return { omitted: "invalid image data" };
  return { base64 };
}

/** A Markdown cell's attachments by file name; the first one a notebook can show counts, as in an output. */
function attachmentsOf(cell: JsonValue): Map<string, Attachment> {
  const images = new Map<string, Attachment>();
  const list = member(cell, "attachments");
  for (const { key, value } of list?.kind === "object" ? list.entries : []) {
    if (images.has(key)) continue;
    let image: Attachment = { omitted: "not a PNG, JPEG, GIF or WebP image" };
    for (const [mime] of RASTER_IMAGES) {
      const raw = stringValue(member(value, mime));
      if (raw === undefined) continue;
      const payload = imagePayload(mime, raw);
      image = "base64" in payload ? { url: `data:${mime};base64,${payload.base64}` } : payload;
      if ("url" in image) break;
    }
    images.set(key, image);
  }
  return images;
}

interface Counters {
  omittedOutputs: number;
  omittedImages: number;
}

/** v3 outputs keep representations as top-level keys instead of a `data` map. */
const V3_DATA_KEYS: Readonly<Record<string, readonly string[]>> = {
  "text/plain": ["text"],
  "text/html": ["html"],
  "application/json": ["json"],
  "text/markdown": ["markdown"],
  "text/latex": ["latex"],
  "image/png": ["png"],
  "image/jpeg": ["jpeg"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "image/svg+xml": ["svg"],
};
const V3_KEYS = ["text", "html", "png", "jpeg", "gif", "webp", "svg", "latex", "json", "markdown", "javascript"] as const;

function outputMember(node: JsonValue, data: JsonValue | undefined, mime: string): JsonValue | undefined {
  const fromData = member(data, mime);
  if (fromData !== undefined) return fromData;
  for (const key of V3_DATA_KEYS[mime] ?? []) {
    const value = member(node, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** What Python prints for an object that has no text of its own: its class, or a figure's size. */
const PLACEHOLDER = /^<(?:[\w.]+ (?:object|(?:object )?at 0x[\da-f]+)|Figure size [^<>]*)>$/i;
const WIDGET_VIEW = "application/vnd.jupyter.widget-view+json";
const WIDGET_STATE = "application/vnd.jupyter.widget-state+json";
/** The text beside a widget when it only spells the object out: `HBox(children=(…))`. */
const WIDGET_REPR = /^(?:[a-z_][\w.]*\(|A Jupyter Widget$)/i;
const BLOCKS = "address, article, blockquote, caption, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, summary, table, tr, ul";

/**
 * The words of an HTML output, a line per block or table row. It is read into an inert document, as
 * html.ts does, so nothing in it runs or loads, and only text comes out.
 */
function htmlText(html: string): string {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  for (const node of body.querySelectorAll("script, style, template, noscript, iframe")) node.remove();
  for (const node of body.querySelectorAll("td br, th br")) node.replaceWith(" "); // a row is one line
  for (const row of body.querySelectorAll("tr")) {
    if (!body.contains(row)) continue; // in a table inside a cell that is text by now
    row.textContent = Array.from(row.cells, cell => cell.textContent.replace(/\s+/g, " ").trim()).join(" | ");
  }
  const texts = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const node = texts.currentNode as Text;
    if (!node.parentElement!.closest("pre")) node.data = node.data.replace(/\s+/g, " ");
  }
  for (const node of body.querySelectorAll("br")) node.replaceWith("\n");
  for (const node of body.querySelectorAll(BLOCKS)) { node.before("\n"); node.after("\n"); }
  return body.textContent.split("\n").filter(line => line.trim()).map(line => line.replace(/^ (?! )/, "").trimEnd()).join("\n");
}

/** A saved progress bar as text, tqdm's (a bar between two labels) or one alone; null for any other widget. */
function progressBar(widgets: ReadonlyMap<string, JsonValue>, id: string): string | null {
  const model = (key: string): { name: string; state: JsonValue | undefined } => {
    const found = widgets.get(key.replace(/^IPY_MODEL_/, ""));
    return { name: plainText(member(found, "model_name")), state: member(found, "state") };
  };
  const own = model(id);
  const children = member(own.state, "children");
  if (children?.kind === "array" && children.items.length > 5) return null;
  const parts = children?.kind === "array" ? children.items.map(child => model(plainText(child))) : [own];
  const bars = parts.filter(part => /^(?:Float|Int)ProgressModel$/.test(part.name));
  if (bars.length !== 1 || !parts.every(part => part === bars[0] || part.name === "HTMLModel")) return null;
  // A value that is not saved is the widget's default.
  const amount = (key: string, standard: number): number => {
    const value = member(bars[0]!.state, key);
    return value?.kind === "number" ? Number(Number(value.raw).toFixed(2)) : standard;
  };
  let counted = false; // tqdm's labels give the count, also of a loop whose length it does not know
  const words = parts.map(part => {
    if (part === bars[0]) return plainText(member(part.state, "description")).slice(0, 1000);
    const label = htmlText(plainText(member(part.state, "value")).slice(0, 1000));
    counted ||= /\d/.test(label);
    return label;
  });
  if (!counted) words.push(`${amount("value", 0)} of ${amount("max", 100)}`);
  return `Progress bar: ${words.join(" ").replace(/\s+/g, " ").trim()}`;
}

/** One `execute_result`/`display_data` output, or null when it has nothing shown. */
function outputFromData(
  node: JsonValue,
  data: JsonValue | undefined,
  label: string,
  path: string,
  counters: Counters,
  widgets: ReadonlyMap<string, JsonValue>,
): Output | null {
  const omittedImages: Array<{ mime: string; omitted: string }> = [];
  for (const [mime] of RASTER_IMAGES) {
    const raw = stringValue(outputMember(node, data, mime));
    if (raw === undefined) continue;
    const payload = imagePayload(mime, raw);
    if ("base64" in payload) {
      return { kind: "image", label, alt: "Cell output image", mime, base64: payload.base64, path };
    }
    counters.omittedImages += 1;
    omittedImages.push({ mime, omitted: payload.omitted });
  }
  const textOutput = (text: string, language: string, name = label): Output =>
    ({ kind: "text", label: name, text: stripTerminalEscapes(normalizeNewlines(text)), language, path });
  const markdown = stringValue(outputMember(node, data, "text/markdown"));
  if (markdown?.trim()) {
    return { kind: "markdown", label, lines: trimBlankEdges(normalizeNewlines(markdown).split("\n")), path };
  }
  const textPlain = stringValue(outputMember(node, data, "text/plain"));
  const view = member(data, WIDGET_VIEW);
  const progress = view && progressBar(widgets, plainText(member(view, "model_id")));
  if (progress) return textOutput(progress, "");
  const widget = view !== undefined && (textPlain === undefined || WIDGET_REPR.test(textPlain.trim()));
  const placeholder = widget || (textPlain !== undefined && PLACEHOLDER.test(textPlain.trim()));
  if (textPlain !== undefined && !placeholder) return textOutput(textPlain, "");
  const html = stringValue(outputMember(node, data, "text/html"));
  if (html !== undefined && !placeholder) return textOutput(html, "html");
  const words = html === undefined ? "" : htmlText(html);
  if (words && !(view && words.startsWith("Failed to display Jupyter Widget"))) return textOutput(words, "", `${label} · text of its HTML`);
  const latex = placeholder ? stringValue(outputMember(node, data, "text/latex")) : undefined;
  if (latex?.trim()) {
    const math = /^\$\$?([^$]+)\$\$?$/.exec(latex.trim())?.[1];
    return math ? textOutput(math.trim(), "math") : textOutput(latex, "latex");
  }
  const jsonValue = outputMember(node, data, "application/json");
  if (jsonValue !== undefined) {
    const json = jsonValue.kind === "string" ? jsonValue.value : jsonOutput(jsonValue);
    return textOutput(json, "json");
  }
  if (view && placeholder) {
    counters.omittedOutputs += 1;
    return { kind: "note", text: "*[Interactive widget, such as a progress bar, not shown.]*", path };
  }
  if (omittedImages.length === 1) {
    const image = omittedImages[0]!;
    return { kind: "note", text: `*[Image output (${image.mime}) not shown: ${image.omitted}.]*`, path };
  }
  if (omittedImages.length > 1) {
    const details = omittedImages.map(image => `${image.mime}: ${image.omitted}`).join(", ");
    return { kind: "note", text: `*[Image outputs not shown (${details}).]*`, path };
  }
  // An SVG image is a document with styles and links of its own, which the sanitizer lets no image be.
  if (placeholder && outputMember(node, data, "image/svg+xml") !== undefined) {
    counters.omittedImages += 1;
    return { kind: "note", text: "*[Image output not shown: it is only stored as SVG, which cannot be shown here.]*", path };
  }
  if (html !== undefined) {
    counters.omittedOutputs += 1;
    return { kind: "note", text: "*[HTML output not shown: it holds no text.]*", path };
  }
  if (textPlain !== undefined) return textOutput(textPlain, "");
  counters.omittedOutputs += 1;
  const names = data?.kind === "object"
    ? data.entries.map(entry => entry.key)
    : V3_KEYS.filter(key => member(node, key) !== undefined);
  if (!names.length) return null;
  const shown = names.slice(0, 4).map(name => cellText(name.slice(0, 60)) + (name.length > 60 ? "…" : ""));
  const extra = names.length > 4 ? `, ${names.length - 4} more` : "";
  return { kind: "note", text: `*[Output not shown (${shown.join(", ")}${extra}).]*`, path };
}

function cellLabel(cell: Extract<Cell, { kind: "code" }>): string {
  const head = cell.executionCount ? `**In [${cell.executionCount}]**` : "**Code cell**";
  return cell.language ? `${head} · ${cell.language}` : head;
}

function cellLineCount(cell: Cell): number {
  if (cell.kind === "markdown") return cell.lines.length;
  if (cell.kind === "raw") return textLines(cell.source).length;
  let total = textLines(cell.source).length;
  for (const output of cell.outputs) {
    total += output.kind === "text" ? textLines(output.text).length : output.kind === "markdown" ? output.lines.length : 1;
  }
  return total;
}

// Match the reader's block parser (CommonMark plus the callout container and KaTeX math
// plugins) so a cell that closes one of those blocks is not mistaken for an unclosed one.
const BOUNDARY_PARSER = createMarkdown(null, DEFAULT_SETTINGS);
const BOUNDARY_PROBE = "mdviewer-cell-boundary-probe-9f3c2";
const ASCII_PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
const HTML_VOID = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);
const HTML_RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes"]);

interface TextEdit { start: number; end: number; text: string }
interface BracketPair { open: number; close: number; image: boolean; inlineEnd: number }
interface TextRange { start: number; end: number }

/** A definition's title that can stand in an image's own brackets: complete, on one line, and nothing that ends a table cell or closes code. */
const INLINE_TITLE = /^([ \t]+(?:"(?:\\[^|`]|[^"\\|`])*"|'(?:\\[^|`]|[^'\\|`])*'|\((?:\\[^|`]|[^()\\|`])*\)))[ \t]*$/;

function referenceKey(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase().toUpperCase();
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** End of a CommonMark code span starting at `start`; an unmatched opener run is skipped. */
/**
 * Work budget for one cell's label scan. The helpers below look ahead for a closer (`$`,
 * `$$`, a quote, `)`); when there is none, the next opener scans again, which is quadratic
 * on hostile input such as a long line of ` $a`, ` $$$` or `[a](`. A cell may spend
 * `SCAN_WORK_PER_CHAR` steps per source character plus `SCAN_WORK_BASE`; a cell that runs
 * out keeps its source unrewritten, so only that cell's labels stay document-global.
 */
const SCAN_WORK_PER_CHAR = 16;
const SCAN_WORK_BASE = 65_536;
const SCAN_BUDGET_EXCEEDED = Symbol("scan budget exceeded");
let scanBudget = Number.POSITIVE_INFINITY;

function spend(steps: number): void {
  scanBudget -= steps;
  if (scanBudget < 0) throw SCAN_BUDGET_EXCEEDED;
}

function codeSpanEnd(text: string, start: number): number {
  const tick = text.charCodeAt(start);
  let run = 0;
  while (start + run < text.length && text.charCodeAt(start + run) === tick) run += 1;
  let at = start + run;
  while (at < text.length) {
    if (text.charCodeAt(at) !== tick) { at += 1; continue; }
    let close = 0;
    while (at + close < text.length && text.charCodeAt(at + close) === tick) close += 1;
    if (close === run) return at + close;
    at += close;
  }
  return start + run;
}

/** End of an inline HTML comment/tag/autolink/declaration, or 0 when `<` is literal text. */
function htmlConstructEnd(text: string, start: number): number {
  if (text.startsWith("<!--", start)) {
    const end = text.indexOf("-->", start + 4);
    spend((end < 0 ? text.length : end) - start + 1);
    return end < 0 ? text.length : end + 3;
  }
  if (text.startsWith("<![CDATA[", start)) {
    const end = text.indexOf("]]>", start + 9);
    spend((end < 0 ? text.length : end) - start + 1);
    return end < 0 ? text.length : end + 3;
  }
  if (text.startsWith("<?", start)) {
    const end = text.indexOf("?>", start + 2);
    spend((end < 0 ? text.length : end) - start + 1);
    return end < 0 ? text.length : end + 2;
  }
  if (text.startsWith("<!", start)) {
    const end = text.indexOf(">", start + 2);
    spend((end < 0 ? text.length : end) - start + 1);
    return end < 0 ? text.length : end + 1;
  }
  let at = start + 1;
  const closing = text.charCodeAt(at) === 47;
  if (closing) at += 1;
  const nameStart = at;
  if (!isAsciiLetter(text.charCodeAt(at))) return 0;
  at += 1;
  while (at < text.length && /[A-Za-z0-9:-]/.test(text[at]!)) { at += 1; spend(1); }
  if (at === nameStart) return 0;
  // Autolink `<scheme:...>`: no whitespace or `<` before `>`.
  if (!closing && text[at] === ":") {
    let end = at + 1;
    while (end < text.length && text[end] !== ">" && !/\s/.test(text[end]!) && text[end] !== "<") { end += 1; spend(1); }
    return text[end] === ">" ? end + 1 : 0;
  }
  if (at < text.length && !/[\s/>]/.test(text[at]!)) return 0;
  if (closing && at < text.length && !/[\s>]/.test(text[at]!)) return 0;
  let quote = "";
  while (at < text.length) {
    spend(1);
    const ch = text[at]!;
    if (quote) {
      if (ch === quote) quote = "";
      at += 1;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; at += 1; continue; }
    if (ch === ">") return at + 1;
    // A tag can carry brackets only inside quoted attribute values. Leaving an unquoted `[`
    // alone keeps comparisons like `a <b and [r] > c` from hiding a real reference.
    if (ch === "<" || ch === "[" || ch === "]") return 0;
    at += 1;
  }
  return 0;
}

/** End of `[label](destination "title")` after its `(`; -1 when it is not an inline link. */
function inlineLinkEnd(text: string, openParen: number): number {
  let at = openParen + 1;
  while (at < text.length && /[ \t\r\n]/.test(text[at]!)) { at += 1; spend(1); }
  if (text[at] === "<") {
    at += 1;
    let closed = false;
    while (at < text.length) {
      spend(1);
      const ch = text[at]!;
      if (ch === "\\") { at += 2; continue; }
      if (ch === "\n" || ch === "<") return -1;
      if (ch === ">") { at += 1; closed = true; break; }
      at += 1;
    }
    if (!closed) return -1;
  } else {
    let depth = 0;
    while (at < text.length) {
      spend(1);
      const ch = text[at]!;
      if (ch === "\\") { at += 2; continue; }
      if (ch === "(") { depth += 1; at += 1; continue; }
      if (ch === ")") {
        if (depth === 0) break;
        depth -= 1; at += 1; continue;
      }
      if (/[ \t\r\n]/.test(ch)) break;
      if (ch.charCodeAt(0) < 0x20) return -1;
      at += 1;
    }
    if (depth !== 0) return -1;
  }
  const destinationEnd = at;
  while (at < text.length && /[ \t\r\n]/.test(text[at]!)) { at += 1; spend(1); }
  if (text[at] === ")") return at + 1;
  if (at === destinationEnd) return -1;
  const opener = text[at];
  const closer = opener === "(" ? ")" : opener === '"' || opener === "'" ? opener : "";
  if (!closer) return -1;
  at += 1;
  let closed = false;
  while (at < text.length) {
    spend(1);
    const ch = text[at]!;
    if (ch === "\\") { at += 2; continue; }
    if (ch === closer) { at += 1; closed = true; break; }
    at += 1;
  }
  if (!closed) return -1;
  while (at < text.length && /[ \t\r\n]/.test(text[at]!)) { at += 1; spend(1); }
  return text[at] === ")" ? at + 1 : -1;
}

/** End of an inline KaTeX span (`$...$` or `$$...$$`), or the delimiter run when unmatched. */
function mathSpanEnd(text: string, start: number): number {
  const previous = start > 0 ? text[start - 1] : undefined;
  if (previous === "\\") return start + 1;
  if (text[start + 1] === "$") {
    if (previous === "$") return start + 2;
    let at = start + 2;
    while (at < text.length) {
      const found = text.indexOf("$$", at);
      spend((found < 0 ? text.length : found + 2) - at + 1);
      if (found < 0) return start + 2;
      let backslashes = 0;
      for (let index = found - 1; index >= start && text[index] === "\\"; index--) backslashes += 1;
      if (backslashes % 2 === 1) { at = found + 2; continue; }
      if (text[found - 1] !== "$" && text[found - 1] !== "\\" && text[found + 2] !== "$") return found + 2;
      at = found + 2;
    }
  }
  if (previous === "$" || (previous !== undefined && /[\w\d]/.test(previous))) return start + 1;
  let at = start + 1;
  while (at < text.length) {
    const found = text.indexOf("$", at);
    spend((found < 0 ? text.length : found + 1) - at + 1);
    if (found < 0) return start + 1;
    let backslashes = 0;
    for (let index = found - 1; index >= start && text[index] === "\\"; index--) backslashes += 1;
    if (backslashes % 2 === 1) { at = found + 1; continue; }
    const after = text[found + 1];
    if (text[found - 1] !== "$" && (after === undefined || /\s/.test(after) || !/[\w\d]/.test(after))) return found + 1;
    at = found + 1;
  }
  return start + 1;
}

function scanBracketPairs(segment: string, base: number, pairs: BracketPair[], tags: TextRange[]): void {
  const stack: Array<{ open: number; image: boolean }> = [];
  let at = 0;
  while (at < segment.length) {
    const ch = segment[at]!;
    if (ch === "\\") {
      const next = segment[at + 1];
      if (next === "(" || next === "[") {
        const end = texSpanEnd(segment, at, false); // a formula: its brackets name nothing
        spend(Math.max(end - at, 1));
        if (end > at) { at = end; continue; }
      }
      at += next !== undefined && ASCII_PUNCTUATION.includes(next) ? 2 : 1;
      continue;
    }
    if (ch === "`") { at = codeSpanEnd(segment, at); continue; }
    if (ch === "<") {
      const end = htmlConstructEnd(segment, at);
      if (end > at) tags.push({ start: base + at, end: base + end });
      at = end > at ? end : at + 1;
      continue;
    }
    if (ch === "$") { at = mathSpanEnd(segment, at); continue; }
    if (ch === "!" && segment[at + 1] === "[") {
      stack.push({ open: at + 1, image: true });
      at += 2;
      continue;
    }
    if (ch === "[") {
      stack.push({ open: at, image: false });
      at += 1;
      continue;
    }
    if (ch === "]") {
      const opened = stack.pop();
      if (opened) {
        const pair: BracketPair = { open: base + opened.open, close: base + at, image: opened.image, inlineEnd: -1 };
        if (segment[at + 1] === "(") {
          const end = inlineLinkEnd(segment, at + 1);
          if (end > 0) pair.inlineEnd = base + end;
        }
        pairs.push(pair);
      }
      at += 1;
      continue;
    }
    at += 1;
  }
}

/** Where the value of an `<img>` tag's `src` stands, and what it says: the first one counts, as in a browser. */
function imageSource(tag: string): { start: number; end: number; value: string } | undefined {
  const attribute = /[\s/]*([^\s/>=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gy;
  attribute.lastIndex = "<img".length;
  for (let match = attribute.exec(tag); match; match = attribute.exec(tag)) {
    if (match[1]!.toLowerCase() !== "src") continue;
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    const end = attribute.lastIndex;
    // Entities are read as in HTML, where a backslash is only a backslash.
    return { start: end - value.length - (match[4] === undefined ? 2 : 0), end, value: BOUNDARY_PARSER.utils.unescapeAll(value.replaceAll("\\", "\\\\")) };
  }
  return undefined;
}

/** The sentence in place of an attachment, as HTML with nothing else in it, so it reads the same in a paragraph and in raw HTML. */
function attachmentNote(name: string, omitted: string): string {
  const shown = name.slice(0, 60).replace(/[^\p{L}\p{N} ]/gu, char => `&#${char.codePointAt(0)};`);
  return `<em>[Image attachment (${shown}) not shown: ${omitted}.]</em>`;
}
const NO_ATTACHMENTS: (name: string) => Attachment = () => ({ omitted: "not in the file" });

/**
 * Keep each Markdown cell's link reference definitions local to that cell. Concatenating the
 * cells would otherwise make labels document-global (the first cell's `[label]: url` wins in
 * every later cell). Labels defined in this cell are prefixed; shortcut and collapsed
 * references become full references so their visible text stays unchanged.
 *
 * On the same scan, which knows code from text, an image that names one of the cell's attachments
 * (`![x](attachment:image.png)`, or `![x][i]` with `[i]: attachment:image.png`) gets the image itself,
 * or a note saying why not.
 */
function namespaceCellReferences(lines: readonly string[], prefix: string, attachment = NO_ATTACHMENTS): string[] {
  const source = lines.join("\n");
  const attached = /attachment:/i.test(source);
  if (!attached && (!source.includes("[") || !source.includes("]"))) return lines.slice();
  const blockTokens: Token[] = [];
  BOUNDARY_PARSER.set({ typographer: false }); // as the view is rendered: there `!!! note` opens no box
  BOUNDARY_PARSER.block.parse(source, BOUNDARY_PARSER, {}, blockTokens);
  const defined = new Map<string, string>();
  // Footnote labels are matched exactly (markdown-it-footnote does not normalize them) and are
  // never shown: a call renders as its number, so renaming them per cell changes nothing visible.
  const footnotes = new Map<string, string>();
  for (const token of blockTokens) {
    const label = (token.meta as { label?: unknown } | null)?.label;
    if (typeof label !== "string") continue;
    if (token.type === "reference_definition" && !defined.has(label)) {
      defined.set(label, `mdviewer-ref-${prefix}${defined.size}`);
    } else if (token.type === "footnote_reference_open" && !footnotes.has(label)) {
      footnotes.set(label, `mdviewer-fn-${prefix}${footnotes.size}`);
    }
  }
  if (!attached && !defined.size && !footnotes.size) return lines.slice();

  const lineStarts = [0];
  for (let index = 0; index < source.length; index++) {
    if (source.charCodeAt(index) === 10) lineStarts.push(index + 1);
  }
  const blocked: TextRange[] = [];
  const edits: TextEdit[] = [];
  /** The attachments that definitions name, by label: each image gets its own, so the bound on repeats holds. */
  const referenced = new Map<string, { name: string; title: string }>();
  const named = new Set<string>();
  const tags: TextRange[] = [];
  for (const [index, token] of blockTokens.entries()) {
    if (!token.map) continue;
    const [startLine, endLine] = token.map;
    if (token.type === "reference_definition") {
      const start = lineStarts[startLine]!;
      const end = lineStarts[endLine] ?? source.length;
      blocked.push({ start, end });
      const label = (token.meta as { label?: unknown } | null)?.label;
      const synthetic = typeof label === "string" ? defined.get(label) : undefined;
      const bracket = source.indexOf("[", start);
      if (synthetic && bracket >= 0 && bracket < end) {
        // Replace the whole label (it may contain escapes or tabs) with the cell-local label.
        let close = bracket + 1;
        while (close < end) {
          if (source[close] === "\\") { close += 2; continue; }
          if (source[close] === "]") break;
          close += 1;
        }
        if (source[close] === "]") edits.push({ start: bracket + 1, end: close, text: synthetic });
        const rest = source.slice(close, end);
        const target = BOUNDARY_PARSER.helpers.parseLinkDestination(rest, /^\]:\s*/.exec(rest)?.[0].length ?? rest.length, rest.length);
        const name = /^attachment:([^]*)$/i.exec(target.str)?.[1];
        // The first definition of a label counts.
        if (attached && target.ok && name !== undefined && !named.has(synthetic))
          referenced.set(synthetic, { name, title: INLINE_TITLE.exec(rest.slice(target.pos).split("\n", 1)[0]!)?.[1] ?? "" });
        named.add(synthetic);
      }
    } else if (token.type === "fence" || token.type === "code_block" || token.type === "html_block" || token.type === "math_block") {
      let end = lineStarts[endLine] ?? source.length;
      // Text after a closing `$$` is a paragraph that starts on the equation's last line.
      const rest = token.type === "math_block" && blockTokens[index + 1]?.map?.[0] === endLine - 1 ? blockTokens[index + 2] : null;
      if (rest) end = source.lastIndexOf(rest.content.split("\n", 1)[0]!, end - 1);
      // Skip what stands before the block's own first characters: a footnote's label, `[^1]: $$x$$`.
      const first = token.markup || token.content.trimStart().split("\n", 1)[0]!;
      const start = Math.max(source.indexOf(first, lineStarts[startLine]), lineStarts[startLine]!);
      blocked.push({ start, end });
      if (token.type === "html_block") tags.push({ start, end });
    }
  }
  blocked.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextRange[] = [];
  for (const range of blocked) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }

  // Scan only unprotected text (reference definitions, fences, code and HTML blocks are out)
  // and never cross a blank line, which ends inline parsing.
  const pairs: BracketPair[] = [];
  scanBudget = SCAN_WORK_PER_CHAR * source.length + SCAN_WORK_BASE;
  const scanInterval = (start: number, end: number): void => {
    if (end <= start) return;
    const text = source.slice(start, end);
    const blank = /\n[ \t]*\n/g;
    let from = 0;
    for (let match = blank.exec(text); match; match = blank.exec(text)) {
      scanBracketPairs(text.slice(from, match.index), start + from, pairs, tags);
      from = match.index + match[0].length;
    }
    scanBracketPairs(text.slice(from), start + from, pairs, tags);
  };
  try {
    let cursor = 0;
    for (const range of merged) {
      scanInterval(cursor, range.start);
      cursor = Math.max(cursor, range.end);
    }
    scanInterval(cursor, source.length);
  } catch (error) {
    if (error === SCAN_BUDGET_EXCEEDED) return lines.slice();
    throw error;
  } finally {
    scanBudget = Number.POSITIVE_INFINITY;
  }

  for (const tag of attached ? tags : []) {
    const html = source.slice(tag.start, tag.end);
    scanHtmlTags(html, { stack: [], rawTag: null }, (name, start, end) => {
      const src = name === "img" ? imageSource(html.slice(start, end)) : undefined;
      const file = /^attachment:([^]*)$/i.exec(src?.value.trim() ?? "")?.[1];
      if (!src || file === undefined) return;
      const image = attachment(file);
      const at = tag.start + start;
      edits.push("url" in image ? { start: at + src.start, end: at + src.end, text: `"${image.url}"` }
        : { start: at, end: tag.start + end, text: attachmentNote(file, image.omitted) });
    });
  }

  pairs.sort((a, b) => a.open - b.open || a.close - b.close);
  const pairsByOpen = new Map<number, BracketPair>();
  for (const pair of pairs) if (!pairsByOpen.has(pair.open)) pairsByOpen.set(pair.open, pair);
  // Only a link's label or destination is skipped, never its text: link text is parsed inline,
  // so a reference image inside it (`[![alt][img]](url)`) still needs its label rewritten.
  // Pairs come in order of their opening bracket, so a range that ends before one never matters again.
  let skipped: TextRange[] = [];
  const skip = (start: number, end: number): void => { skipped.push({ start, end }); };
  const footnoteCall = (pair: BracketPair): void => {
    const text = source.slice(pair.open + 1, pair.close);
    const synthetic = text.startsWith("^") ? footnotes.get(text.slice(1)) : undefined;
    if (synthetic && !/[ \n]/.test(text)) edits.push({ start: pair.open + 2, end: pair.close, text: synthetic });
  };
  const referencedImage = (pair: BracketPair, end: number, synthetic: string): boolean => {
    const file = pair.image ? referenced.get(synthetic) : undefined;
    if (!file) return false;
    const image = attachment(file.name);
    edits.push("url" in image ? { start: pair.close + 1, end, text: `(${image.url}${file.title})` }
      : { start: pair.open - 1, end, text: attachmentNote(file.name, image.omitted) });
    return true;
  };
  for (const pair of pairs) {
    skipped = skipped.filter(range => range.end >= pair.open);
    if (skipped.some(range => pair.open >= range.start)) continue;
    if (pair.inlineEnd > 0) {
      skip(pair.close + 1, pair.inlineEnd - 1);
      if (!attached || !pair.image) continue;
      const start = pair.close + 2 + /^\s*/.exec(source.slice(pair.close + 2, pair.inlineEnd))![0].length;
      const target = BOUNDARY_PARSER.helpers.parseLinkDestination(source, start, pair.inlineEnd);
      const name = /^attachment:([^]*)$/i.exec(target.str)?.[1];
      if (!target.ok || name === undefined) continue;
      const image = attachment(name);
      if ("url" in image) edits.push({ start, end: target.pos, text: image.url });
      else edits.push({ start: pair.open - 1, end: pair.inlineEnd, text: attachmentNote(name, image.omitted) });
      continue;
    }
    const text = source.slice(pair.open + 1, pair.close);
    const labelPair = source[pair.close + 1] === "[" ? pairsByOpen.get(pair.close + 1) : undefined;
    if (labelPair) {
      const rawLabel = source.slice(labelPair.open + 1, labelPair.close);
      if (rawLabel === "") {
        const synthetic = defined.get(referenceKey(text));
        if (synthetic) {
          if (!referencedImage(pair, labelPair.close + 1, synthetic)) edits.push({ start: labelPair.open + 1, end: labelPair.close, text: synthetic });
          skip(labelPair.open, labelPair.close);
        } else footnoteCall(pair);
        continue;
      }
      const synthetic = defined.get(referenceKey(rawLabel));
      if (synthetic) {
        if (!referencedImage(pair, labelPair.close + 1, synthetic)) edits.push({ start: labelPair.open + 1, end: labelPair.close, text: synthetic });
        skip(labelPair.open, labelPair.close);
      } else footnoteCall(pair);
      continue;
    }
    const synthetic = defined.get(referenceKey(text));
    if (synthetic) {
      if (!referencedImage(pair, pair.close + 1, synthetic)) edits.push({ start: pair.close + 1, end: pair.close + 1, text: `[${synthetic}]` });
    } else footnoteCall(pair);
  }
  if (!edits.length) return lines.slice();
  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let at = 0;
  for (const edit of edits) {
    if (edit.start < at) continue;
    out += source.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  out += source.slice(at);
  return out === source ? lines.slice() : out.split("\n");
}

interface CellCloser { tag?: string; text: string; container?: boolean }
interface HtmlScanState { stack: CellCloser[]; rawTag: string | null }

/** Follow the tags of raw HTML, telling `opened` each opening one; returns where a tag without an end starts, or -1. */
function scanHtmlTags(fragment: string, state: HtmlScanState, opened?: (name: string, start: number, end: number) => void): number {
  let at = 0;
  while (at < fragment.length) {
    if (state.rawTag) {
      const closing = state.rawTag;
      let found = -1;
      const lower = fragment.toLowerCase();
      const needle = `</${closing}`;
      let from = at;
      while (true) {
        const index = lower.indexOf(needle, from);
        if (index < 0) break;
        const after = fragment[index + needle.length];
        if (after === undefined || /[\s/>]/.test(after)) { found = index; break; }
        from = index + 1;
      }
      if (found < 0) return -1;
      at = found;
      state.rawTag = null;
    }
    const lt = fragment.indexOf("<", at);
    if (lt < 0) return -1;
    at = lt;
    if (fragment.startsWith("<!--", at)) {
      const end = fragment.indexOf("-->", at + 4);
      if (end < 0) return -1;
      at = end + 3;
      continue;
    }
    if (fragment.startsWith("<![CDATA[", at)) {
      const end = fragment.indexOf("]]>", at + 9);
      if (end < 0) return -1;
      at = end + 3;
      continue;
    }
    if (fragment.startsWith("<?", at)) {
      const end = fragment.indexOf("?>", at + 2);
      if (end < 0) return -1;
      at = end + 2;
      continue;
    }
    if (fragment.startsWith("<!", at)) {
      const end = fragment.indexOf(">", at + 2);
      if (end < 0) return -1;
      at = end + 1;
      continue;
    }
    let tagAt = at + 1;
    const closing = fragment[tagAt] === "/";
    if (closing) tagAt += 1;
    const nameStart = tagAt;
    if (!isAsciiLetter(fragment.charCodeAt(tagAt))) { at += 1; continue; }
    tagAt += 1;
    while (tagAt < fragment.length && /[A-Za-z0-9:-]/.test(fragment[tagAt]!)) tagAt += 1;
    const name = fragment.slice(nameStart, tagAt).toLowerCase();
    const end = tagEnd(fragment, at);
    if (end === Infinity) return at;
    const selfClosing = fragment.slice(tagAt, end - 1).trimEnd().endsWith("/");
    if (closing) {
      if (state.rawTag === name) state.rawTag = null;
      for (let index = state.stack.length - 1; index >= 0; index--) {
        if (state.stack[index]!.tag === name) { state.stack.length = index; break; }
      }
    } else {
      opened?.(name, at, end);
      // One of LIVE that a cell leaves open is a word (`Fix the <video> tag.`), and shown as one if nothing closes it.
      if (!HTML_VOID.has(name) && !LIVE.includes(name) && !selfClosing) {
        state.stack.push({ tag: name, text: `</${name}>` });
        if (HTML_RAW_TEXT.has(name)) state.rawTag = name;
      }
    }
    at = end;
  }
  return -1;
}

/**
 * Raw HTML cut off inside a tag (`<div class='card`) would take what follows, all later cells too, for the
 * rest of that tag. So it is shown as text, with the opening tags after it in its block, which it had taken in.
 */
function showCutTags(lines: readonly string[]): readonly string[] {
  const source = lines.join("\n");
  if (!/<\/?[a-z]/i.test(source)) return lines;
  const tokens: Token[] = [];
  BOUNDARY_PARSER.block.parse(source, BOUNDARY_PARSER, {}, tokens);
  const shown = lines.slice();
  for (const token of tokens) {
    if (token.type !== "html_block" || !token.map) continue;
    const cut = scanHtmlTags(token.content, { stack: [], rawTag: null });
    if (cut < 0) continue;
    const before = token.content.slice(0, cut).split("\n");
    // The block's lines are the ends of the source's: without the marks of a quote or list around it.
    token.content.slice(cut).split("\n").forEach((text, index) => {
      const at = token.map![0] + before.length - 1 + index;
      const line = shown[at];
      if (line === undefined) return;
      const start = Math.max(0, line.length - text.length);
      shown[at] = line.slice(0, start) + line.slice(start).replace(/<(?!\/[a-z][^<>"']*>)/gi, "&lt;");
    });
  }
  return shown;
}

/**
 * Closers for everything left open by one Markdown cell, in nesting order: unclosed raw HTML
 * elements (e.g. `<details>`), a fenced code block, `$$` math block, HTML comment/declaration
 * or `:::` callout covering the probe line after the cell. The probe token is identified by
 * its line map, so cell text that happens to equal the probe cannot trigger a false closer.
 * Open structures are tracked in token order so an HTML element wrapping a callout closes
 * after the callout (and one inside it closes before). Nested callouts close with the
 * outermost marker because the container rule closes its outer block at the first matching
 * marker and auto-closes inner ones; one marker per nesting level would leave stray `:::`
 * paragraphs. Auto-close tokens after the probe are not visited.
 */
function cellClosers(lines: readonly string[]): string[] {
  if (!lines.length) return [];
  const source = lines.join("\n");
  if (!/[<`~$:]/.test(source)) return [];
  const probeLine = source.split("\n").length + 1;
  const tokens = BOUNDARY_PARSER.parse(`${source}\n\n${BOUNDARY_PROBE}`, {});
  showPlaceholders(tokens); // words need no closing tag
  const state: HtmlScanState = { stack: [], rawTag: null };
  let containerDepth = 0;
  const coversProbe = (token: Token): boolean => !!token.map && token.map[0] <= probeLine && probeLine < token.map[1];
  const visitInline = (list: readonly Token[]): void => {
    for (const token of list) {
      if (token.type === "html_inline" || token.type === "html_block") scanHtmlTags(token.content, state);
      if (token.children) visitInline(token.children);
    }
  };
  for (const token of tokens) {
    if (token.type.startsWith("container_")) {
      if (token.nesting === 1) {
        if (containerDepth === 0) {
          const marker = /^:{3,}$/.test(token.markup) ? token.markup : ":::";
          state.stack.push({ text: marker, container: true });
        }
        containerDepth += 1;
      } else if (token.nesting === -1) {
        containerDepth = Math.max(0, containerDepth - 1);
        if (containerDepth === 0) {
          for (let index = state.stack.length - 1; index >= 0; index--) {
            if (state.stack[index]!.container) { state.stack.length = index; break; }
          }
        }
      }
      continue;
    }
    if (token.type === "html_block") {
      scanHtmlTags(token.content, state);
      if (coversProbe(token)) {
        const content = token.content;
        if (/^ {0,3}<!--/.test(content)) state.stack.push({ text: "-->" });
        else if (/^ {0,3}<\?/.test(content)) state.stack.push({ text: "?>" });
        else if (/^ {0,3}<!\[CDATA\[/.test(content)) state.stack.push({ text: "]]>" });
        else if (/^ {0,3}<![A-Za-z]/.test(content)) state.stack.push({ text: ">" });
        break;
      }
      continue;
    }
    if (token.type === "inline") {
      if (token.children) visitInline(token.children);
      if (coversProbe(token)) break;
      continue;
    }
    if (coversProbe(token)) {
      if (token.type === "fence") state.stack.push({ text: token.markup });
      else if (token.type === "math_block") state.stack.push({ text: "$$" });
      break;
    }
  }
  return state.stack.slice().reverse().map(entry => entry.text);
}

export function notebookView(text: string, size: string, lens: Lens, options: ReadableOptions): Readable {
  const parsed = parseJson(text);
  const invalid = (problem: Problem, problems: Problem[]): Readable => {
    lens.line(`Jupyter Notebook · ${size} · invalid document`);
    lens.line();
    lens.line(`Line ${problem.line}, column ${problem.column}: ${cellText(problem.message)}`);
    lens.line();
    lens.line(fence(text));
    return { markdown: lens.finish(), problems, truncated: false, map: lens.map };
  };
  if (!parsed.value) return invalid(parsed.problem, [parsed.problem]);
  const root = parsed.value;

  let rawCells: JsonValue[] | null = null;
  const cellsValue = member(root, "cells");
  if (cellsValue?.kind === "array") {
    rawCells = cellsValue.items;
  } else {
    const worksheets = member(root, "worksheets");
    if (worksheets?.kind === "array") {
      rawCells = [];
      for (const sheet of worksheets.items) {
        const sheetCells = member(sheet, "cells");
        if (sheetCells?.kind === "array") {
          for (const cell of sheetCells.items) rawCells.push(cell);
        } else rawCells.push(sheet);
      }
    }
  }
  if (!rawCells) {
    const problem: Problem = {
      message: "Not a Jupyter notebook: expected a JSON object with a cells or worksheets list.",
      line: root.line,
      column: root.column,
    };
    return invalid(problem, [problem]);
  }

  const language = languageOf(root);
  const widgetState = member(member(member(member(root, "metadata"), "widgets"), WIDGET_STATE), "state");
  const widgets = new Map(widgetState?.kind === "object" ? widgetState.entries.map(entry => [entry.key, entry.value]) : []);
  const cells: Cell[] = [];
  const problems: Problem[] = [];
  let invalidCells = 0;
  let markdownCount = 0;
  let codeCount = 0;
  let rawCount = 0;
  let outputCount = 0;
  let attachments = 0;
  let totalLines = 0;
  const counters: Counters = { omittedOutputs: 0, omittedImages: 0 };

  const addProblem = (node: JsonValue, message: string): void => {
    invalidCells += 1;
    if (problems.length < MAX_PROBLEMS) problems.push({ message, line: node.line, column: node.column });
  };

  for (const [index, node] of rawCells.entries()) {
    const path = `$[${index}]`;
    const type = member(node, "cell_type");
    if (node.kind !== "object") {
      addProblem(node, `Cell ${index + 1} is not a valid cell object.`);
      continue;
    }
    if (type?.kind !== "string") {
      addProblem(node, `Cell ${index + 1} is missing a valid cell type.`);
      continue;
    }
    const cellType = type.value;
    if (cellType === "markdown" || cellType === "heading") {
      const source = normalizeNewlines(stringValue(member(node, "source")) ?? stringValue(member(node, "text")) ?? "");
      const trimmed = trimBlankEdges(source.split("\n"));
      let markdown: string;
      if (cellType === "heading") {
        const levelValue = member(node, "level");
        const parsedLevel = levelValue?.kind === "number" ? Number(levelValue.raw) : 1;
        const level = Number.isFinite(parsedLevel) ? Math.min(6, Math.max(1, Math.trunc(parsedLevel))) : 1;
        markdown = trimmed.length ? `${"#".repeat(level)} ${trimmed[0]}\n${trimmed.slice(1).join("\n")}`.trimEnd() : "";
      } else {
        markdown = trimmed.join("\n");
      }
      const lines = markdown === "" ? [] : markdown.split("\n");
      const images = attachmentsOf(node);
      cells.push({ kind: "markdown", lines, images, path });
      markdownCount += 1;
      totalLines += lines.length;
      for (const image of images.values()) if ("omitted" in image) attachments += 1;
      continue;
    }
    if (cellType === "raw") {
      const source = normalizeNewlines(stringValue(member(node, "source")) ?? stringValue(member(node, "text")) ?? "").replace(/\n+$/, "");
      cells.push({ kind: "raw", source, path });
      rawCount += 1;
      totalLines += textLines(source).length;
      continue;
    }
    if (cellType !== "code") {
      addProblem(node, `Cell ${index + 1} has an unsupported cell type "${cellType.slice(0, MAX_LABEL)}".`);
      continue;
    }
    const source = normalizeNewlines(stringValue(member(node, "source")) ?? stringValue(member(node, "input")) ?? "").replace(/\n+$/, "");
    const ownLanguage = plainText(member(node, "language")).trim().toLowerCase();
    const cellLanguageId = Object.hasOwn(LANGUAGE_NAMES, ownLanguage) ? LANGUAGE_NAMES[ownLanguage]! : language;
    const outputs: Output[] = [];
    const outputsValue = member(node, "outputs");
    if (outputsValue?.kind === "array") {
      for (const [outIndex, outNode] of outputsValue.items.entries()) {
        const outPath = `${path}.outputs[${outIndex}]`;
        outputCount += 1;
        if (outNode.kind !== "object") {
          counters.omittedOutputs += 1;
          continue;
        }
        const outType = member(outNode, "output_type");
        const kind = outType?.kind === "string" ? outType.value : "";
        if (kind === "stream") {
          const rawName = (plainText(member(outNode, "name")) || plainText(member(outNode, "stream"))).trim();
          const name = rawName === "stdout" ? "stdout" : rawName === "stderr" ? "stderr" : rawName ? rawName.slice(0, MAX_LABEL) : "output";
          const streamText = streamOutput(stringValue(member(outNode, "text")) ?? "").replace(/\n+$/, "");
          outputs.push({ kind: "text", label: `**${cellText(name)}**`, text: streamText, language: "", path: outPath });
        } else if (kind === "execute_result" || kind === "display_data" || kind === "pyout") {
          const countValue = kind === "execute_result" || kind === "pyout"
            ? executionCount(member(outNode, "execution_count")) ?? executionCount(member(outNode, "prompt_number"))
            : null;
          const label = kind === "display_data" ? "**Display output**" : countValue ? `**Out [${countValue}]**` : "**Output**";
          const output = outputFromData(outNode, member(outNode, "data"), label, outPath, counters, widgets);
          if (output) outputs.push(output);
        } else if (kind === "error" || kind === "pyerr") {
          const ename = errorText(member(outNode, "ename"));
          const evalue = errorText(member(outNode, "evalue"));
          const traceValue = member(outNode, "traceback");
          const trace = traceValue?.kind === "array"
            ? traceValue.items.map(item => item.kind === "string" ? item.value : "").join("\n")
            : stringValue(traceValue) ?? "";
          const cleaned = stripTerminalEscapes(normalizeNewlines(trace)).replace(/\n+$/, "");
          const head = `**Error**${ename ? ` · ${cellText(ename)}` : ""}${evalue ? `: ${cellText(evalue)}` : ""}`;
          outputs.push({ kind: "text", label: head, text: cleaned, language: "", path: outPath });
        } else {
          counters.omittedOutputs += 1;
        }
      }
    }
    const cell: Extract<Cell, { kind: "code" }> = {
      kind: "code",
      executionCount: executionCount(member(node, "execution_count")) ?? executionCount(member(node, "prompt_number")),
      source, language: cellLanguageId, outputs, path,
    };
    cells.push(cell);
    codeCount += 1;
    totalLines += cellLineCount(cell);
  }

  // A notebook whose cells all had a missing or unknown type is not readable as a notebook.
  if (!cells.length && invalidCells) {
    const first = problems[0] ?? { message: "This notebook has no readable cells.", line: 1, column: 1 };
    return invalid(first, problems);
  }

  const breakdown: string[] = [];
  if (markdownCount) breakdown.push(`${markdownCount} Markdown`);
  if (codeCount) breakdown.push(`${codeCount} code`);
  if (rawCount) breakdown.push(`${rawCount} raw`);
  let summary = `${count(rawCells.length, "cell")}${invalidCells ? `, ${invalidCells} not valid` : ""}`;
  if (breakdown.length) summary += ` (${breakdown.join(", ")})`;
  const facts = [`Jupyter Notebook · ${size} · ${summary}`];
  if (outputCount) facts.push(count(outputCount, "output"));
  if (attachments) facts.push(`${count(attachments, "attachment")} not shown`);
  if (counters.omittedOutputs) facts.push(`${count(counters.omittedOutputs, "other output")} not shown`);
  if (counters.omittedImages) facts.push(`${count(counters.omittedImages, "image")} not shown`);
  lens.line(facts.join(" · "));
  lens.line();

  const maxCells = budget(options.maxRecords, 500);
  const maxLines = budget(options.maxLines, 20000);
  let cellsShown = 0;
  let linesShown = 0;
  let cutByCells = false;
  let cutByLines = false;
  let markdownBlocks = 0;
  // The file bounds what its attachments add when each is shown once; showing one again spends this.
  let repeatRoom = MAX_IMAGE_BASE64;
  const attachmentIn = (images: Map<string, Attachment>) => (name: string): Attachment => {
    let decoded = name;
    try { decoded = decodeURIComponent(name); } catch { /* a bare `%`: the name as written */ }
    const image = images.get(name) ?? images.get(decoded) ?? NO_ATTACHMENTS(name);
    if ("omitted" in image) return image;
    if (image.used && (repeatRoom -= image.url.length) < 0) return { omitted: "shown too often" };
    image.used = true;
    return image;
  };
  const markdownBlock = (shown: readonly string[], path: string, images?: Map<string, Attachment>): void => {
    const namespaced = namespaceCellReferences(showCutTags(shown), `${markdownBlocks}-`, images && attachmentIn(images));
    const closers = cellClosers(namespaced);
    // A cell's unclosed block (or one cut by maxLines) must end here so it cannot swallow
    // later cells, labels or the truncation notice.
    lens.line([namespaced.join("\n"), ...closers].join("\n"), path);
    markdownBlocks += 1;
  };

  for (const cell of cells) {
    if (cellsShown >= maxCells) { cutByCells = true; break; }
    const need = cellLineCount(cell);
    const remaining = maxLines - linesShown;
    if (need > remaining) {
      cutByLines = true;
      if (remaining <= 0) break;
    }
    cellsShown += 1;
    const take = Math.min(need, remaining);
    // A column-0 HTML comment ends any open list, footnote definition, blockquote or indented context
    // from the previous cell before this cell starts, without visible output (markdown-it-footnote's
    // definitions and lists otherwise absorb an indented cell). No raw tag reaches over it (rawHtml.ts).
    lens.line(CELL_BOUNDARY); lens.line();

    if (cell.kind === "markdown") {
      if (take > 0) {
        markdownBlock(cell.lines.slice(0, take), cell.path, cell.images);
      }
      if (cell.lines.length) lens.line();
    } else if (cell.kind === "raw") {
      const shown = textLines(cell.source).slice(0, take);
      lens.line("**Raw cell**", cell.path); lens.line();
      lens.line(fence(shown.join("\n")), cell.path); lens.line();
    } else {
      lens.line(cellLabel(cell), cell.path); lens.line();
      let left = take;
      const sourceLines = textLines(cell.source);
      const sourceTake = Math.min(sourceLines.length, left);
      lens.line(fence(sourceLines.slice(0, sourceTake).join("\n"), cell.language), cell.path); lens.line();
      left -= sourceTake;
      if (sourceTake === sourceLines.length) {
        for (const output of cell.outputs) {
          if (left <= 0) break;
          if (output.kind === "image") {
            lens.line(output.label, output.path); lens.line();
            lens.line(`![${output.alt}](data:${output.mime};base64,${output.base64})`, output.path); lens.line();
            left -= 1;
          } else if (output.kind === "note") {
            lens.line(output.text, output.path); lens.line();
            left -= 1;
          } else if (output.kind === "markdown") {
            const outTake = Math.min(output.lines.length, left);
            lens.line(output.label, output.path); lens.line();
            markdownBlock(output.lines.slice(0, outTake), output.path); lens.line();
            // As between cells: an indented output or a list must not run on into what follows.
            lens.line(CELL_BOUNDARY); lens.line();
            left -= outTake;
            if (outTake < output.lines.length) break;
          } else {
            const outLines = textLines(output.text);
            const outTake = Math.min(outLines.length, left);
            lens.line(output.label, output.path); lens.line();
            lens.line(fence(outLines.slice(0, outTake).join("\n"), output.language), output.path); lens.line();
            left -= outTake;
            if (outTake < outLines.length) break;
          }
        }
      }
    }
    linesShown += take;
    if (cutByLines) break;
  }

  const truncated = cutByLines || cutByCells;
  if (cutByLines) lens.line(`Showing ${linesShown.toLocaleString("en-US")} of ${totalLines.toLocaleString("en-US")} lines.`);
  if (cutByCells) lens.line(`Showing ${cellsShown.toLocaleString("en-US")} of ${cells.length.toLocaleString("en-US")} cells.`);
  if (problems.length) {
    lens.line();
    lens.line("## Problems", "$");
    lens.line();
    for (const problem of problems) {
      lens.line(`- Line ${problem.line}, column ${problem.column}: ${cellText(problem.message)}`, "$");
    }
    if (invalidCells > problems.length) {
      lens.line();
      lens.line(`Showing the first ${problems.length.toLocaleString("en-US")} of ${invalidCells.toLocaleString("en-US")} problems.`);
    }
  }
  return { markdown: lens.finish(), problems, truncated, map: lens.map };
}
