import type { Token } from "markdown-it";
import { DEFAULT_SETTINGS } from "../app/settings";
import { createMarkdown } from "../render/markdown";
import { cellText, fence } from "./escape";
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
 * sequences removed) and non-raster representations are fenced literally, raster image outputs
 * are embedded only when they are a valid base64 PNG, JPEG, GIF or WebP under a size cap, and
 * anything else is counted as not shown. Every label derived from the file is escaped with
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
  | { kind: "note"; text: string; path: string };

type Cell =
  | { kind: "markdown"; lines: string[]; path: string }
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
  "image/png": ["png"],
  "image/jpeg": ["jpeg"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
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

/** One `execute_result`/`display_data` output, or null when it has nothing shown. */
function outputFromData(
  node: JsonValue,
  data: JsonValue | undefined,
  label: string,
  path: string,
  counters: Counters,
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
  const textOutput = (text: string, language: string): Output =>
    ({ kind: "text", label, text: stripTerminalEscapes(normalizeNewlines(text)), language, path });
  const textPlain = stringValue(outputMember(node, data, "text/plain"));
  if (textPlain !== undefined) return textOutput(textPlain, "");
  const html = stringValue(outputMember(node, data, "text/html"));
  if (html !== undefined) return textOutput(html, "html");
  const jsonValue = outputMember(node, data, "application/json");
  if (jsonValue !== undefined) {
    const json = jsonValue.kind === "string" ? jsonValue.value : jsonOutput(jsonValue);
    return textOutput(json, "json");
  }
  const markdown = stringValue(outputMember(node, data, "text/markdown"));
  if (markdown !== undefined) return textOutput(markdown, "markdown");
  if (omittedImages.length === 1) {
    const image = omittedImages[0]!;
    return { kind: "note", text: `*[Image output (${image.mime}) not shown: ${image.omitted}.]*`, path };
  }
  if (omittedImages.length > 1) {
    const details = omittedImages.map(image => `${image.mime}: ${image.omitted}`).join(", ");
    return { kind: "note", text: `*[Image outputs not shown (${details}).]*`, path };
  }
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
    total += output.kind === "text" ? textLines(output.text).length : 1;
  }
  return total;
}

// Match the reader's block parser (CommonMark plus the callout container and KaTeX math
// plugins) so a cell that closes one of those blocks is not mistaken for an unclosed one.
const BOUNDARY_PARSER = createMarkdown(null, DEFAULT_SETTINGS);
const BOUNDARY_PROBE = "mdviewer-cell-boundary-probe-9f3c2";

/**
 * Markdown blocks opened in one cell (a fenced code block, HTML comment/declaration/raw tag,
 * `$$` math block or `:::` callout) would otherwise swallow the lines that follow the cell.
 * Parse the shown slice with the reader's block rules and a probe line after a blank boundary:
 * if a block still contains the probe at its end, append its closer (and the outermost open
 * callout's marker after it). Nested callouts close with the outermost marker, because the
 * container rule closes its outer block at the first matching marker and auto-closes inner
 * ones; appending one marker per nesting level would leave stray `:::` paragraphs. Blocks
 * inside a closed container end with it, so they need no closer.
 */
function markdownCellCloser(lines: readonly string[]): string | null {
  if (!lines.some(line => /```|~~~|<!--|<!\[CDATA\[|<![A-Za-z]|<\?|<(?:pre|script|style|textarea)(?=[\s>]|$)|:{3,}|\$\$/i.test(line))) return null;
  const tokens = BOUNDARY_PARSER.parse(`${lines.join("\n")}\n\n${BOUNDARY_PROBE}`, {});
  const stack: Token[] = [];
  let leaf: Token | null = null;
  let around: Token[] = [];
  for (const token of tokens) {
    if (token.nesting === 1) stack.push(token);
    else if (token.nesting === -1) stack.pop();
    if (token.nesting !== 0) continue;
    if (token.type === "fence" || token.type === "math_block" || token.type === "html_block") {
      if (token.content.trimEnd().endsWith(BOUNDARY_PROBE)) {
        leaf = token;
        around = stack.slice();
        break;
      }
      continue;
    }
    if (token.type === "inline" && token.content.trimEnd().endsWith(BOUNDARY_PROBE)) {
      around = stack.slice();
      break;
    }
  }
  let closer: string | null = null;
  if (leaf?.type === "fence") closer = leaf.markup;
  else if (leaf?.type === "math_block") closer = "$$";
  else if (leaf?.type === "html_block") {
    const content = leaf.content;
    if (/^ {0,3}<!--/.test(content)) closer = "-->";
    else if (/^ {0,3}<\?/.test(content)) closer = "?>";
    else if (/^ {0,3}<!\[CDATA\[/.test(content)) closer = "]]>";
    else if (/^ {0,3}<![A-Za-z]/.test(content)) closer = ">";
    else {
      const tag = /^ {0,3}<(pre|script|style|textarea)(?=[\s>]|$)/i.exec(content);
      if (tag) closer = `</${tag[1]!.toLowerCase()}>`;
    }
  }
  const container = around.find(token => token.nesting === 1 && token.type.startsWith("container_"));
  if (container) {
    const marker = /^:{3,}$/.test(container.markup) ? container.markup : ":::";
    closer = closer ? `${closer}\n${marker}` : marker;
  }
  return closer;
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
      cells.push({ kind: "markdown", lines, path });
      markdownCount += 1;
      totalLines += lines.length;
      const cellAttachments = member(node, "attachments");
      if (cellAttachments?.kind === "object") attachments += cellAttachments.entries.length;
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
          const streamText = stripTerminalEscapes(normalizeNewlines(stringValue(member(outNode, "text")) ?? "")).replace(/\n+$/, "");
          outputs.push({ kind: "text", label: `**${cellText(name)}**`, text: streamText, language: "", path: outPath });
        } else if (kind === "execute_result" || kind === "display_data" || kind === "pyout") {
          const countValue = kind === "execute_result" || kind === "pyout"
            ? executionCount(member(outNode, "execution_count")) ?? executionCount(member(outNode, "prompt_number"))
            : null;
          const label = kind === "display_data" ? "**Display output**" : countValue ? `**Out [${countValue}]**` : "**Output**";
          const output = outputFromData(outNode, member(outNode, "data"), label, outPath, counters);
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

    if (cell.kind === "markdown") {
      if (take > 0) {
        const shown = cell.lines.slice(0, take);
        const closing = markdownCellCloser(shown);
        // A cell's unclosed block (or one cut by maxLines) must end here so it cannot swallow
        // later cells, labels or the truncation notice.
        lens.line(closing ? `${shown.join("\n")}\n${closing}` : shown.join("\n"), cell.path);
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
