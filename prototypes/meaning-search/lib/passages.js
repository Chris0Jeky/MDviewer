// Cutting Markdown files into passages, and the order in which they are read.

export const PASSAGE_CHARS = 1800;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git", "dist", "build"]);

/** `path` is relative to the picked folder's parent, so its first part is the folder the reader chose. */
export function wanted(path, size) {
  const folders = path.split("/").slice(1, -1);
  return /\.(md|markdown)$/i.test(path) && size <= MAX_FILE_BYTES && !folders.some((part) => SKIPPED_FOLDERS.has(part));
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}#{1,6}(\s|$)/;

/** Headings, whole code fences and paragraphs, in order. Blank lines stay with the block above. */
function blocks(text) {
  const out = [];
  let fence = null; // the open fence's marker
  let block = null;
  const open = (kind) => out.push((block = { kind, lines: [] }));
  for (const line of text.replace(/^\uFEFF/, "").split(/\r\n?|\n/)) {
    const mark = FENCE.exec(line);
    if (fence) {
      block.lines.push(line);
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) {
        fence = null;
        block = null;
      }
    } else if (mark && !(mark[1][0] === "`" && mark[2].includes("`"))) {
      fence = mark[1];
      open("fence");
      block.lines.push(line);
    } else if (HEADING.test(line)) {
      open("heading");
      block.lines.push(line);
      block = null;
    } else if (!line.trim()) {
      if (block) block.lines.push(line);
      else if (out.length) out[out.length - 1].lines.push(line);
      block = null;
    } else {
      if (!block) open("text");
      block.lines.push(line);
    }
  }
  return out;
}

/** Cut one over-long block at line ends, else at a space, else anywhere (never inside a surrogate pair). */
function cutLong(text, max) {
  const parts = [];
  let rest = text;
  while (rest.length > max) {
    let at = rest.lastIndexOf("\n", max);
    if (at < max / 2) at = rest.lastIndexOf(" ", max);
    if (at < max / 2) at = /[\uD800-\uDBFF]/.test(rest[max - 1]) ? max - 1 : max;
    parts.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^[\n ]/, "");
  }
  parts.push(rest);
  return parts;
}

export function splitPassages(text, max = PASSAGE_CHARS) {
  const passages = [];
  let current = "";
  let hasBody = false; // a passage of headings alone takes the text that follows
  const flush = () => {
    if (current.trim()) passages.push(current.trim());
    current = "";
    hasBody = false;
  };
  for (const block of blocks(text)) {
    const whole = block.lines.join("\n");
    if (block.kind === "heading" && hasBody) flush();
    if (current && current.length + 1 + whole.length > max && (hasBody || whole.length <= max)) flush();
    const joined = current ? `${current}\n${whole}` : whole;
    const parts = joined.length > max ? cutLong(joined, max) : [joined];
    for (const part of parts.slice(0, -1)) {
      current = part;
      flush();
    }
    current = parts[parts.length - 1];
    if (block.kind !== "heading") hasBody = true;
  }
  flush();
  return passages;
}

export const fileName = (path) => path.slice(path.lastIndexOf("/") + 1);

export const fileWords = (path) => fileName(path).replace(/\.(md|markdown)$/i, "").replace(/[-_.]+/g, " ").trim();

/** The first top-level heading outside code, else the first heading, else the file's words. */
export function documentTitle(text, path) {
  const headings = blocks(text).filter((block) => block.kind === "heading").map((block) => block.lines[0].trim());
  const heading = headings.find((line) => /^#\s/.test(line)) ?? headings[0];
  return heading?.replace(/^#+\s*/, "").replace(/\s+#+$/, "").trim() || fileWords(path);
}

/** What the model is given for a passage. */
export const modelText = (path, title, passage) => `${fileWords(path)} | ${title}\n${passage}`;

/**
 * Files become documents and passages. Passages are in reading order: the first passage of every
 * file (newest file first), then all the later ones, so every file is findable early.
 */
export function prepare(files, max = PASSAGE_CHARS) {
  const documents = [];
  const first = [];
  const later = [];
  for (const file of [...files].sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path))) {
    const cuts = splitPassages(file.text, max);
    if (!cuts.length) continue;
    const doc = { id: documents.length, path: file.path, title: documentTitle(file.text, file.path) };
    documents.push(doc);
    cuts.forEach((text, i) => (i ? later : first).push({ doc: doc.id, text }));
  }
  return { documents, passages: [...first, ...later] };
}
