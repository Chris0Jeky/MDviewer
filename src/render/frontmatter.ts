/**
 * Leading front matter: recognise it, blank it for rendering, read it tolerantly. YAML between `---`
 * lines, or TOML between `+++` lines (Hugo), which the card shows as written.
 *
 * Both pipelines call `readFrontMatter` before parsing. The block is replaced by the same
 * number of empty lines so markdown-it source maps keep pointing at the original lines;
 * a document without front matter is returned unchanged (paginated output stays identical).
 * The reader shows the result as a Properties card; pagination omits it.
 *
 * No YAML dependency: a line reader for flat keys, one level of nesting, lists, quoted
 * strings and block scalars. Anything else leaves `entries` null and the card shows raw text.
 */

export interface FrontMatterEntry {
  key: string;
  value: string | string[];
}

export interface FrontMatterProblem {
  /** 1-based line in the original document. */
  line: number;
  message: string;
}

export interface FrontMatter {
  /** The text between the fences ("" when the block never closes). */
  raw: string;
  /** Lines blanked from the body, fences and empty lines before them included; 0 when unterminated. */
  lineCount: number;
  /** Parsed fields, or null when the reader does not understand the YAML. */
  entries: FrontMatterEntry[] | null;
  problems: FrontMatterProblem[];
}

const FENCE_OPEN = /^\uFEFF?(---|\+\+\+)[ \t]*$/;
const FENCE_CLOSE = /^(?:---|\.\.\.)[ \t]*$/;
const TOML_CLOSE = /^\+\+\+[ \t]*$/;
const TOML_START = /^\s*(?:\[[^\]]*\]{1,2}[ \t]*(?:#|$)|(?:[\w.-]+|"[^"]*"|'[^']*')[ \t]*=)/;
// Every quantifier here is followed by a disjoint class or the end, so matching stays linear.
const PLAIN_KEY = /^([\p{L}\p{N}_][\p{L}\p{N}_.-]*|"[^"]*"|'[^']*')[ \t]*:(?:[ \t]|$)/u;
// Also keys such as `date created`, `$schema`, `a/b` and `📅 due`: up to four words, without the marks of
// Markdown or of a sentence, and not a numbered item. `key_line` in search.rs has the same rules.
const WORD = String.raw`[^\s:\x60*[\]<>|{}"\\#,;!]`;
const KEY_LINE = new RegExp(String.raw`^( *)("[^"]*"|'[^']*'|(?!\d+[.)] )[\p{L}\p{N}_$/\u2300-\u23FF\u2600-\u27BF\u2B00-\u2BFF\u{1F000}-\u{1FAFF}]${WORD}*(?: +${WORD}+){0,3})[ \t]*:(?:[ \t]+(.*))?$`, "u");
const BLOCK_SCALAR = /^[|>][-+]?\d?$/;

/** Split `text` into lines lazily: front matter is small, documents may be 25 MB. */
function* lines(text: string): Generator<{ line: string; end: number }> {
  let start = 0;
  while (start <= text.length) {
    const newline = text.indexOf("\n", start);
    const stop = newline === -1 ? text.length : newline;
    yield { line: text.slice(start, stop).replace(/\r$/, ""), end: newline === -1 ? stop : stop + 1 };
    if (newline === -1) return;
    start = newline + 1;
  }
}

export function readFrontMatter(text: string): { body: string; frontMatter: FrontMatter | null } {
  const none = { body: text, frontMatter: null };
  const iterator = lines(text);
  let first = iterator.next();
  let before = 0; // empty lines above the block
  for (; !first.done && !first.value.line.trim(); first = iterator.next()) before++;
  const fence = first.done ? null : FENCE_OPEN.exec(first.value.line);
  if (!fence) return none;
  const toml = fence[1] === "+++";
  const inner: string[] = [];
  for (const { line, end } of iterator) {
    if ((toml ? TOML_CLOSE : FENCE_CLOSE).test(line)) {
      if (!(toml ? TOML_START.test(firstContent(inner)) : isYaml(inner, before > 0))) return none;
      const lineCount = before + inner.length + 2;
      const raw = inner.join("\n");
      return {
        body: "\n".repeat(lineCount) + text.slice(end),
        frontMatter: { raw, lineCount, ...(toml ? { entries: null, problems: [] } : parseYaml(inner, before + 2)) },
      };
    }
    inner.push(line);
  }
  // A leading thematic break is ordinary Markdown; only YAML-shaped text is a broken block.
  if (toml || before || !PLAIN_KEY.test(inner[0] ?? "")) return none;
  return {
    body: text,
    frontMatter: {
      raw: "", lineCount: 0, entries: null,
      problems: [{ line: 1, message: "Front matter starts on line 1 but never closes with ---. Tools that read it will ignore the file's properties." }],
    },
  };
}

const firstContent = (inner: readonly string[]): string => inner.find(line => line.trim() && !/^\s*#/.test(line)) ?? "";

/**
 * Front matter, or text between two rules? On line 1, a first `key:` without spaces or signs settles it.
 * A key such as `date created`, or a block below empty lines, could as well be a heading underlined with
 * `---` ("Part one: the start"), and nothing the author wrote may vanish. So there every line has to be a
 * field, a list item or an indented line, none may be empty, and it takes two fields (one is enough on
 * line 1 when its key has no space).
 */
function isYaml(inner: readonly string[], below: boolean): boolean {
  if (!below && PLAIN_KEY.test(firstContent(inner))) return true;
  const keys = inner.map(line => KEY_LINE.exec(line)).filter(match => match?.[1] === "");
  return keys.length > (below || /\s/.test(keys[0]?.[2] ?? "") ? 1 : 0)
    && KEY_LINE.exec(inner[0]!)?.[1] === "" && inner.every(line => /^\s+\S|^- /.test(line) || KEY_LINE.test(line));
}

function stripComment(value: string): string {
  const at = value.search(/^#(?=\s|$)|[ \t]#/); // `#fff` alone is a value
  return (at === -1 ? value : value.slice(0, at)).trimEnd();
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t" };

function unquoteKey(key: string): string {
  return /^["']/.test(key) ? key.slice(1, -1) : key;
}

/** Returns the scalar value, or undefined when this reader does not understand it. */
function scalar(value: string): string | string[] | undefined {
  if (value.startsWith('"')) {
    const match = /^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/.exec(value);
    return match ? match[1]!.replace(/\\(.)/g, (_, char: string) => ESCAPES[char] ?? char) : undefined;
  }
  if (value.startsWith("'")) {
    const match = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(value);
    return match ? match[1]!.replace(/''/g, "'") : undefined;
  }
  if (value.startsWith("[")) {
    const match = /^\[(.*)\](?:\s+#.*)?$/.exec(value);
    if (!match) return undefined;
    const items: string[] = [];
    for (const item of match[1]!.split(",").map(part => part.trim()).filter(Boolean)) {
      const parsed = scalar(item);
      if (typeof parsed !== "string") return undefined;
      items.push(parsed);
    }
    return items;
  }
  if (/^[{&*!%@`]/.test(value)) return undefined;
  return stripComment(value);
}

function plainColonProblem(value: string, key: string, line: number): FrontMatterProblem | null {
  if (/^["'[{|>]/.test(value) || !/: /.test(stripComment(value))) return null;
  return { line, message: `The value of "${key}" contains ": " but is not quoted, so YAML rejects the whole block. Wrap the value in quotes.` };
}

/** `firstLine` is the 1-based document line of `inner[0]`. */
function parseYaml(inner: readonly string[], firstLine: number): Pick<FrontMatter, "entries" | "problems"> {
  const entries: FrontMatterEntry[] = [];
  const problems: FrontMatterProblem[] = [];
  let understood = true;
  let parent: string | null = null; // a key whose value is a nested map
  let parentIndent = 0;
  let list: string[] | null = null; // the list currently being filled
  for (let index = 0; index < inner.length; index++) {
    const line = inner[index]!;
    const documentLine = index + firstLine;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/\t/.test(line.match(/^\s*/)![0])) { understood = false; continue; }
    const item = /^( *)- +(.*)$/.exec(line);
    if (item && list && (item[1]!.length > 0 || parent === null)) {
      const parsed = scalar(item[2]!.trimEnd());
      if (typeof parsed === "string") list.push(parsed); else understood = false;
      continue;
    }
    const keyLine = KEY_LINE.exec(line);
    if (!keyLine) { understood = false; continue; }
    const indent = keyLine[1]!.length;
    // One nesting level, at one indent; anything deeper is shown raw.
    if (indent > 0 && (parent === null || (parentIndent && indent !== parentIndent))) { understood = false; continue; }
    if (indent > 0) parentIndent = indent;
    else { parent = null; parentIndent = 0; }
    const key: string = indent > 0 ? `${parent}.${unquoteKey(keyLine[2]!)}` : unquoteKey(keyLine[2]!);
    const value = (keyLine[3] ?? "").trimEnd();
    list = null;
    const problem = plainColonProblem(value, key, documentLine);
    if (problem) problems.push(problem);
    if (!value) {
      // Either a list, a nested map, or an empty value; the next lines decide.
      let next = "";
      for (let ahead = index + 1; ahead < inner.length && !next; ahead++) {
        if (inner[ahead]!.trim() && !/^\s*#/.test(inner[ahead]!)) next = inner[ahead]!;
      }
      if (/^ *- /.test(next)) { list = []; entries.push({ key, value: list }); }
      else if (indent === 0 && /^ +\S/.test(next)) parent = key;
      else entries.push({ key, value: "" });
      continue;
    }
    if (BLOCK_SCALAR.test(value)) {
      const body: string[] = [];
      while (index + 1 < inner.length && (!inner[index + 1]!.trim() || /^\s/.test(inner[index + 1]!))
        && (inner[index + 1]!.match(/^ */)![0].length > indent || !inner[index + 1]!.trim())) {
        body.push(inner[++index]!.trimEnd());
      }
      while (body.length && !body[body.length - 1]) body.pop();
      // Remove only the scalar's own indentation; deeper indentation is content.
      const base = Math.min(...body.filter(Boolean).map(line => line.match(/^ */)![0].length));
      for (const [at, line] of body.entries()) body[at] = line.slice(base);
      entries.push({ key, value: value.startsWith("|") ? body.join("\n") : body.join(" ").replace(/ {2,}/g, " ") });
      continue;
    }
    const parsed = scalar(value);
    if (parsed === undefined) { understood = false; continue; }
    entries.push({ key, value: parsed });
  }
  return { entries: understood ? entries : null, problems };
}

export type FrontMatterKind = "skill" | "agent" | "memory";

/**
 * Which Claude Code file this is, from its path when known, else its keys.
 * ponytail: the reader passes basenames until bound documents carry display paths (S0); agents then match.
 */
export function frontMatterKind(fileName: string, frontMatter: FrontMatter): FrontMatterKind | null {
  const path = fileName.replace(/\\/g, "/").toLowerCase();
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (base === "skill.md") return "skill";
  if (/(?:^|\/)\.claude\/agents\/[^/]+\.md$/.test(path)) return "agent";
  if (/(?:^|\/)memory\/[^/]+\.md$/.test(path) && base !== "memory.md") return "memory";
  // Agents are recognised by path only: a `tools` key alone also appears in ordinary notes.
  return frontMatter.entries?.some(entry => entry.key === "metadata.type") ? "memory" : null;
}

const KIND_LABEL: Record<FrontMatterKind, string> = { skill: "skill", agent: "agent definition", memory: "memory file" };

/** Structural problems plus the required keys for skills, agents and memory files. */
export function frontMatterProblems(fileName: string, frontMatter: FrontMatter): FrontMatterProblem[] {
  const problems = [...frontMatter.problems];
  const kind = frontMatterKind(fileName, frontMatter);
  if (!kind || !frontMatter.entries) return problems;
  const present = new Set(frontMatter.entries.filter(entry => entry.value.length).map(entry => entry.key));
  for (const key of ["name", "description"]) {
    if (!present.has(key)) {
      problems.push({ line: 1, message: `This ${KIND_LABEL[kind]} has no "${key}". Claude Code needs a name and a description to load it.` });
    }
  }
  return problems;
}
