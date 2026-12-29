# Readable data, version 1

Status: **specification drafted 2026-11-12 on the owner's request. D0 to D3 (including both halves of
D3), D4 (parsers #281, native #284, webview #288), the D6 readability pass (#293), D5's pure copy functions
(#289) and the D5 webview (copy menu and Save readable view as Markdown, #299), and D7's HTML (`.html`, `.htm`,
#347), source code by extension and diffs (`.diff`, `.patch`), XML (`.xml`), subtitles (`.srt`, `.vtt`),
Jupyter notebooks (`.ipynb`) and config files (`.env`, `.ini`, `.properties`, `.conf`) are done.** Owner direction: MDviewer should "take structured JSON and other similar difficult to read
files" and create "structured more human readable versions".

## The idea

A data file opens as a readable document. MDviewer derives Markdown from the data with a pure,
deterministic function and shows that Markdown in the reader it already has.

- **Everything the reader does for Markdown then works for data**: outline, search, copy, themes,
  live reload when an agent rewrites the file, and the paginated PDF.
- **The file is never changed by viewing it.** Edit shows the raw text, like a notepad.
- **Nothing leaves the machine and nothing is guessed by a model.** The same input always gives the
  same view. An AI-written explanation of a file is out of scope: it would break the local-only
  contract. A generator outside MDviewer can write one as Markdown.

## Terms

| Term | Meaning |
| --- | --- |
| Data document | A file of a supported data format, open in MDviewer |
| Readable view | The Markdown derived from a data document |
| Lens | A recogniser for one known shape of data plus the layout for it |

## Formats

| Phase | Formats | Extensions | New dependency |
| --- | --- | --- | --- |
| 1 | JSON, JSON with comments and trailing commas, JSON Lines | `.json`, `.jsonc`, `.jsonl`, `.ndjson` | None |
| 1 | Plain text | `.txt`, `.log` | None |
| 2 | YAML, TOML, CSV and TSV | `.yaml`, `.yml`, `.toml`, `.csv`, `.tsv` | One parser each for YAML and TOML, loaded only when needed |

The kind comes from the extension. A `.json` file that fails strict parsing is retried as JSON with
comments, and the view says so.

**Plain text** (owner request 2026-11-12: MDviewer should work as a notepad). Its readable view is
the text itself in one unhighlighted block, wrapped like the reader's code blocks. A Markdown fence
leaves its content literal, so nothing in the text becomes structure, and every line break, blank
line and space is kept exactly (escaped paragraphs would collapse leading spaces). No lens and no
parsing; the budget is 20,000 lines, cut like the other budgets. Edit shows the raw text. A `.txt`
file is never read as Markdown, even when it looks like Markdown (an assumption the owner can
reverse).

Plain text and source-code previews count all logical lines, but keep only the requested
prefix for display. CRLF, CR and LF each end one line. A final delimiter does not start an extra
line. “Show all” and Edit still work from the original source; the preview is not a shortened
copy of the document. See the [bounded-line measurements](../evidence/readable-line-tail.md).

Not in version 1: log parsing (a `.log` file opens as plain text), `.svg` and raster images as
single-image documents, and the D8 containers.

## The three modes

| Mode | Data document shows |
| --- | --- |
| Read | The readable view |
| Edit | The raw source text; the preview pane shows the readable view |
| PDF | The readable view, paginated with the usual guarantees |

No new chrome. The status bar names the format.

## The generic lens

It must make any valid file readable:

The same generic layout applies inside YAML multi-document and conversation views; their framing stays intact.

- **Top.** A title (the file name) and one overview line: format, size and top-level shape, for
  example "object with 12 keys" or "list of 340 records".
- **Object.** One key and value table comes first, then sections for the larger members. Both
  groups keep file order, at every depth. Sections use headings down to level 4, then nested lists.
- **Row-sized values** stay in that table: non-block scalars, empty objects and lists, lists of
  at most eight non-block scalars, and objects of at most four non-block scalar members. Inline
  lists use commas; inline objects use `key: value · key: value`. Either must be under 80 characters.
  String items containing a separator (`, `, ` · ` or `: `) are quoted. Inline values spend their
  full value count; hints apply to scalar rows, not inside inline collections.
- **Lists of records** become tables when their objects have unique keys and scalar or short
  scalar-list values (at most eight items). One nested object level is flattened as `parent.child`;
  an empty nested object stays `{}`. Columns follow first appearance across all records, with
  blanks for missing members. A collision or more than 32 columns falls back to the unflattened
  test, then sections. Columns containing only non-empty numbers are right-aligned; CSV numbers
  must match JSON's number grammar. A cell's string gets a detail section only when it holds embedded JSON, is clearly Markdown, or
  sits under a prose key and is a block on its own account (a line break, or longer than 160
  characters); not where literal strings are forced (generic data inside a conversation). Anything
  else is already whole in its cell.
- **JSON Lines records** use the same table when all valid records qualify, even beyond the shown
  range. A right-aligned `line` column gives source line numbers (`#` if `line` collides; sections
  if both collide). Invalid records in the shown range follow the table, with their original record
  numbers and source. The overview includes the invalid count; record and value budgets still apply.
- **List of other objects** becomes one subsection per item, labelled by the first of `name`,
  `title`, `id`, `key`, `label`, `type` that the item has, else by `key[index]` using the list's key,
  or `[index]` for a root list or a list directly inside another list. Labels use plain text.
- **List of scalars** is an inline list when short, else a bulleted list.
- **Block strings** exceed 160 characters, contain line breaks, clearly contain Markdown, or hold
  embedded JSON. A prose key alone never makes a short string a block. Embedded JSON is expanded
  and labelled first; otherwise a prose key (`description`, `prompt`, `content`, `text`, `message`,
  `body`, `summary`, `instructions`, `system`) or clear Markdown gives a Markdown blockquote unless
  literal text is forced. Other multi-line strings use an unlabelled fence, preserving indentation;
  other long lines use a literal span. Cells keep their full text with line breaks as `<br>`.
- **Clear Markdown** is a fenced block, two or more list items, or a heading. In a script or a config file
  `# ` starts a comment, so a heading counts only with a blank line (or the text's edge) on both
  sides, unless the last word of the key is a prose key, `readme`, `md`, `markdown` or `notes`
  (`system_prompt`, `README.md`). Text is never Markdown when it starts with `#!`, or when the last word of
  its key names code: `run`, `script`, `command`, `code` and similar, or a file extension such as in
  `setup.sh` and `nginx.conf`.
- **Typed-looking strings** are double-quoted: JSON numbers, `true`, `false`, `null`, or text with
  leading or trailing whitespace in a string with no line break. Empty strings keep
  `"" (empty string)`. CSV and TSV cells stay plain text, including empty cells.
- **CSV delimiter.** Excel's first line `sep=;` names it (any one character) and is not shown. Else a
  `.tsv` name means tabs, and a `.csv` file uses the comma, semicolon or tab its header holds outside
  quotes. If the header holds several, the one most records repeat as often wins; a delimiter before a
  space counts less, a decimal comma (`1,20`) not at all, and a tie goes to the comma. Only the first
  65,536 characters are looked at. A header with none of them, or whose delimiter no later record holds,
  is a title or a comment above the table. It means commas, unless the records below it are clearly a table
  of semicolons or tabs: the same number of them in at least four of five records, no comma that may be the
  delimiter in the first, and for semicolons also a blank line above or a column of figures under a name.
  Where two lines in a row have none of them but the same number of commas, commas win: the lines above
  (`From;1.1.`) are facts about that table.
- **Empty lines** in CSV and TSV are not rows. A line of empty fields (`,,`), of spaces or with a quoted
  empty field (`""`) is. Line numbers stay those of the file.
- **Hints are appended, never substituted.** An epoch or ISO time under a time-like key gains a
  local date in muted text. Time-like keys include camelCase endings such as `createdAt`,
  `startTime` and `lastSeenTs`; numeric epochs must fall between 2000-01-01 and 2100-01-01 UTC.
  Durations and byte sizes gain a human form when the key names the unit.
- **Empty values** (`{}`, `[]`, `""`, `null`) are shown as what they are.

## Wide tables (#301)

- **Reader.** Every table sits in a `.reader-table` box (`wrapTables` in `src/desktop/render.ts`, carrying the table's source range like a code block's wrapper). A table of six or more columns keeps each cell on a natural line (capped at 22em) and scrolls sideways inside that box; the card and the page never scroll sideways. Fewer columns reflow to the card. Headers are never broken inside a word.
- **PDF.** A table always reflows to the page width and is never zoomed or clipped. Seven or more columns also get a smaller type size (`print.css`: 7, 10 and 14 columns). Past about 16 columns of long values the columns still break words; that is the cost of the no-clip guarantee in portrait.
- **Collapsed content.** What a view folds itself (tool calls, metadata, a masked config value) stays closed in the PDF, so its content is not printed; the pagination audit ignores blocks inside it. A section the author wrote, in an HTML file or a notebook, is printed open, as in Markdown.

## Fidelity

1. Keys are shown verbatim. Within an object's table and among its sections the order is the file's order; the table comes before the sections.
2. Every scalar is shown exactly as written. Numbers keep their source text, so large integers and
   `1.0` are not altered. This needs MDviewer's own small parser, which also gives line and column
   for errors, tolerates comments, keeps duplicate keys and records where each value sits.
   Columns count UTF-16 code units in every format (an emoji is two).
   A YAML alias reads `alias of &name (anchor at line N)`; an alias with no anchor before it is
   reported as a problem.
3. Nothing is dropped silently. Anything collapsed or cut states how much, and offers the rest.
   Comments in YAML, TOML and JSON have no place in the view, so the overview counts them and says that
   Edit shows them.
4. Data cannot create structure. Every value is escaped, so a string holding `|`, a backtick,
   `# heading`, `- [ ]` or HTML shows as that text. Strings rendered as Markdown pass the same
   sanitiser as any document. Actionable controls are off in data documents.
5. In a string rendered as Markdown, only Markdown is read. HTML, entities (`&lt;`) and `{name}` show as
   typed; dashes and quotes are not replaced. A block of link definitions stays one when the text uses a
   label in it as `[words][label]`, or as `[label]` where some target in the block is a web address, a path
   or a file name; its addresses are read as they are. Otherwise `[ERROR]: timeout` and `[FILE]: config.yaml`
   show as typed, and so does a footnote nothing refers to. A link written `<https://…>` keeps its angle
   brackets and still opens, and the target of a `[words](target "title")` is read as it is. A callout's title (`::: warning Use <tool>`) shows as typed. Code and maths are
   literal as in any document. A notebook's Markdown cells are documents of their own, so their HTML is read;
   only the dashes and quotes rule covers them. Still lost, as in any Markdown: words after the language on a
   code fence's opening line, table cells beyond the header's columns, link definitions no text uses beside
   one that is used, a backslash before punctuation (`C:\_tmp` shows as `C:_tmp`, `\d+\.\d+` as `\d+.\d+`),
   and the marks of emphasis (`__init__` shows as a bold `init`). Prose cannot tell those from Markdown that
   means it; in code spans and blocks they stay.

## The conversation lens

Recognised by shape, not by file name: a list or JSON Lines file whose records carry a role and
content (the common chat-message shape), or agent transcript records that wrap such a message.

- One section per turn, labelled by role, with its time when present.
- A turn carrying only tool results is headed as a tool result, with its actual role in parentheses.
- Message text is rendered as Markdown.
- Tool calls, tool results and thinking are collapsed, each with its name and a one-line summary.
- An OpenAI-style assistant turn with `tool_calls` and no content is a turn; its calls are counted
  by function name.
- The overview counts turns and tool calls by name, and gives the time span (earliest to latest
  readable time, whatever the file order) and token totals when the file has them. Plain decimals
  add exactly; other spellings (an exponent) are shown as "about". A reply that Claude Code writes as
  several records with one `message.id` counts once per session (`sessionId`), with the usage of its last record; an
  `id` elsewhere, or an empty one, means nothing here.
- A record the lens does not understand is shown with the generic lens, collapsed. It is never
  skipped.

## Errors and size

- **Invalid file.** Read shows what is wrong with line and column, then the raw text, for JSON, YAML and
  TOML within the line budget of plain text. Edit works.
  In JSON Lines, good lines render and bad lines are listed.
- **Large file.** The 25 MB file limit stays (native read, `MAX_FILE_BYTES`; web input,
  `SIZE_HARD_BYTES`). The readable view is built to a budget
  (initially 20,000 values, or 500 records of a JSON Lines file), then offers the next part and
  "Show all". The overview always describes the whole file. Budgets are set by measurement.
  Memory is bounded before the budget applies: a YAML stream composes at most 10,000 documents
  (the rest are counted, not read or checked, and the overview says so; once only those unread
  documents remain the view is not cut short and no Show more/Show all offer is shown), and CSV
  and TSV keep cells only for the rows the values budget can hold, while still counting every row
  and column. Fields outside those retained rows are scanned for delimiters, line positions and
  malformed quoting without constructing discarded cell values.
- **Large view.** The large-document confirmation (`SIZE_SOFT_BYTES`, about 250 KB, "Pagination
  may briefly freeze the page") today measures the file's bytes at open. For a data document it
  also counts the readable view, which can be larger than the file (listed under Boundaries).

## Boundaries that change

| Boundary | Change |
| --- | --- |
| Native open (`file_policy.rs`) | Accepts the listed extensions; same local-path, size and encoding rules |
| Relative links (`open_relative`) | Stay Markdown-only, enforced in `open_relative` (not left to the open policy): a link would open and bind its target with no dialog, so it never opens a data or text file |
| Save and Save As | Write the raw text through the same conflict-safe replace; the destination keeps a data extension |
| Web build | File picker and drop accept the listed extensions |
| Large-document confirmation | For a data document, also counts the readable view's size at open |
| File associations | None registered; MDviewer does not become the default app for data files |
| Network, telemetry | No change |

File paths inside data are shown as text, not links. Web links follow the existing link rule.

## Copy

Copying a block gives its Markdown from day one, so a table pastes straight into an issue.

Slice D5 adds, for JSON, JSON Lines, YAML, TOML and CSV (not plain text), four reader commands in the
More menu and the palette: Copy value, Copy path (JSONPath), Copy path (jq) and Copy subtree as JSON.
The target is the value the reader's last selection sits on: the stamped `data-src` line of its block (a
table row is one line, and a cell takes its row's line) maps through `Readable.map` to a path, and
`src/data/copy.ts` does the rest. A flattened table cell therefore names its row; a table header
names the table; with no selection the target is the whole document. A path the parsed file does not
hold (JSON expanded inside a string) copies nothing and says so. For JSON Lines the jq form indexes
the slurped array, and the notice says `jq -s`. "Copy reference" for a data document appends the value
path (`file.json#$.owners[1]`) instead of readable-view line numbers. "Save readable view as Markdown…"
(any data kind) saves exactly the render text as `name.readable.md` through the Save a copy path; the open
document, its binding and its dirty baseline do not change. Code: `src/desktop/reader/dataCopy.ts`.

## The seam

One module, `src/data/`, with no DOM and no dependencies in phase 1:

```ts
export type DataKind = "json" | "jsonl" | "yaml" | "toml" | "csv" | "text";
export function dataKindOf(fileName: string): DataKind | null;
export function prepare(kind: DataKind): Promise<void>;
export function toReadable(text: string, kind: DataKind, options?: ReadableOptions): Readable;
export interface Readable {
  markdown: string;      // the readable view
  problems: Problem[];   // parse errors with line and column
  truncated: boolean;    // a budget cut the view short
  map: ReadonlyMap<number, string>; // line of the readable view -> path of the value it shows
}
```

Call `await prepare(kind)` before conversion: YAML is loaded dynamically and cached; other kinds resolve immediately.
The reader and the workspace each call it at the one point where document text becomes render
text. The document keeps its raw text; only the render text is derived.

## Conformance

`tests/fixtures/data/` holds invented files. Each `name.json` (or other format) has a
`name.readable.md` with the exact readable view. One property test covers rule 4 of Fidelity: for
generated strings, the rendered text equals the input and no element appears that the layout did
not make. No real file ever becomes a fixture.

## Slices

| Slice | Content | Needs |
| --- | --- | --- |
| D0 | This specification | — |
| D1 | `src/data/`: parser for JSON, JSON with comments and JSON Lines; the generic lens; plain text; budgets; fixtures | — |
| D2 | The conversation lens | D1 |
| D3 | Opening and showing data documents: native and web open, Read, Edit and PDF, errors, live reload, Save | D1; the shell (S3) on main |
| D4 | YAML, TOML, CSV and TSV | D1, D3 |
| D5 | Copy value, path and subtree; agent data files in the Library; save the readable view as Markdown (done: #289, #290, #299) | D3 |
| D6 | Readability pass: one table per object, row-sized values inline, record tables with shallow nesting and for JSON Lines, typed strings quoted, literal blocks | D1 to D4 |
| D7 | More text-shaped kinds ([complete push](2026-11-13-complete-push.md), Track D). **HTML (`.html`, `.htm`):** the body is shown as HTML through the reader's own pipeline, so the one sanitizer decides what survives (no scripts, styles, frames, forms, autoloading or remote resources; relative images load as for Markdown; authored inputs stay inert). The view is a title, an overview line naming the title, links and images, a line naming what was not run or loaded, and the body as one HTML block (blank lines become empty comments so the block cannot end early, also inside `<pre>`). **Source code:** common source files by extension (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.rs`, `.go`, `.java`, `.c`, `.h`, `.cc`, `.cpp`, `.hpp`, `.cs`, `.php`, `.rb`, `.kt`, `.kts`, `.swift`, `.scala`, `.sh`, `.bash`, `.zsh`, `.ps1`, `.sql`, `.css`, `.vue`, `.svelte`, `.graphql`, `.gql`, `.r`, `.tex`, `.latex`, `.mk`, `.tf`, `.hcl`, `.nginx`, `.dockerfile`) show an overview line with format, size and line count, then one fenced block in the matching bundled Shiki language with a fence longer than any backtick run in the shown content. The `maxLines` budget (default 20,000) closes the fence and states `Showing X of Y lines.` when cut; empty files, CRLF and missing final newlines are handled. **Diffs (`.diff`, `.patch`):** a pure linear parser reads `diff --git` and plain `---`/`+++` multi-file patches, new, deleted, renamed, copied and binary files, multiple hunks and `\ No newline at end of file`; malformed or truncated input is shown rather than dropped. The overview line has size, file count, total added and removed lines and any binary file count; each file gets a safely escaped heading, a +/− line count with its status, and a fenced `diff` block of its raw patch. The commits that `git format-patch`, `git show` and `git log -p` put around the patches each get a heading with the subject, then who wrote it, when and its hash, the message as escaped text with its own line breaks, and what git lists after it (the changed files) as it is; the files stand one level below. Encoded mail subjects and names are decoded, and a mail's other headers are left out; a commit quoted in a mail's message is part of the message. Whole-file stats stay complete while `maxLines` bounds shown patch lines across sections, closing any cut fence and stating `Showing X of Y lines.`; at most 10,000 sections are kept for display (the rest are counted in the overview and the view says so), and content-free header stubs fold into one section so hostile input stays bounded. **XML (`.xml`):** a small pure linear parser reads elements, attributes, namespaces (prefixes and `xmlns` declarations kept as written), text, CDATA, comments and processing instructions into a nested bullet tree; an element with only text is one line, multi-line text becomes a blockquote, and comments and instructions stay visible while the XML declaration and DOCTYPE are framing (the DOCTYPE is counted in the overview). Names, attribute values and text are escaped so data cannot create Markdown or HTML; past 23 nested levels a subtree is shown as one fenced `xml` block, and the `maxValues` budget (default 20,000; elements, attributes, text fragments, comments and instructions) bounds the tree. Invalid XML (including raw characters not allowed in XML 1.0 and a literal `]]>` in character data) reports the first problem with line and column, then the raw text. **Subtitles (`.srt`, `.vtt`):** cues become a timeline list whose bullets carry the index or WebVTT identifier, start and end times, cue settings and text (line breaks as `<br>`; the format's own markup is left out and never interpreted: in WebVTT the times inside the words, `<c>`, `<v>` (its speaker stays, as `Name: `), `<i>`, `<b>`, `<u>`, `<ruby>`, `<rt>` and `<lang>`, in SRT `<i>`, `<b>`, `<u>` and `<font …>`; anything else in angle brackets is text; WebVTT's six entities are decoded; a line that automatic captions repeat in the next cue is shown again, as the file has it); WebVTT `NOTE`, `STYLE` and `REGION` blocks are skipped and counted; in WebVTT only an empty line ends a cue, so a line of spaces inside one is text, unless the next cue follows it; text that a blank line cuts off from its cue is shown with that cue and listed as a problem, but a number alone before a timing line is that cue's number (double-spaced files); a line inside a cue that is a full timing starts the next cue without a blank line too, and a line of digits before it (in WebVTT also one like the cue's own identifier, `cue-1` then `cue-2`) is its number, while other words stay with the cue above and `A --> B` is text; invalid cue blocks are counted in the overview and the first 100 problems are listed with line and column in a Problems section while the valid cues still show (the rest are counted; a file with no valid cue shows its first problem and the raw text). The `maxRecords` budget (default 500) and the value budget bound the list. **Jupyter notebooks (`.ipynb`):** notebook v4 (`cells`) and v3 (`worksheets[].cells`) shapes are read with the shared JSON parser; Markdown cells are shown as Markdown through the reader's own pipeline, code cells become a fenced block in the notebook language when it is one of the bundled languages (labelled with the execution count; raw cells are fenced literally), and outputs are data, never executed or rendered as HTML: stream/result text, tracebacks and non-raster representations (`text/html`, `application/json`) are fenced literally with terminal escape sequences removed, a carriage return in stream text writes over its line and the cursor moves up and down between lines as in a terminal (progress bars show their last state, nested ones too), a `text/markdown` output is shown through the same pipeline as a Markdown cell, also when real plain text is stored beside it, as in Jupyter (R stores both for a table, and the Markdown is the readable one), while HTML never takes the place of real plain text, and when an output's text is only an object's name (`<IPython.core.display.HTML object>`, `<Figure size 640x480 with 1 Axes>`) what the file holds beside it stands in: the words of its HTML, read into an inert document and fenced as text, a line per block or table row; its LaTeX as an equation; or a sentence saying why it is not shown (an SVG-only plot, since the sanitizer lets no image be SVG, or HTML without words); so does a widget (an output with `application/vnd.jupyter.widget-view+json` whose text only spells the object out, `HBox(children=(…))`): the words of its HTML, a progress bar's last value and labels when the notebook saved its widgets' state, or a sentence; raster image outputs are embedded only when their base64 payload has the matching PNG, JPEG, GIF or WebP magic bytes under a 2 MB base64 cap (invalid raster candidates fall through to other representations or text fallbacks), and other MIME representations are named and counted as not shown. An image pasted into a Markdown cell (`![x](attachment:image.png)`, `![x][i]` with `[i]: attachment:image.png`, or an `<img>` tag) is embedded from that cell's own `attachments` under the same rules, or a sentence says why not, in place of the image or tag; showing the same attachments again adds at most 2 MB to the view. A Markdown cell or output cut off inside a tag (`<div class='card`) shows that tag, and the opening tags after it in its block, as text, so it cannot take in the cells that follow; a `<video>`, `<audio>`, `<select>`, `<template>` or `<noscript>` that a cell leaves open is shown as text, as in any document, and so is a closing one that the cell never opened: no cell closes a tag of another. A notebook with valid cells beside malformed ones lists the problems with line and column while showing the valid cells; one with no readable cell is an invalid document (first problem, then raw text). The `maxLines` budget (default 20,000 content lines) and `maxRecords` budget (default 500 cells) bound the view, closing cut fences and stating `Showing X of Y lines.` or `Showing X of Y cells.`. **Config (`.env`, `.ini`, `.properties`, `.conf`):** comments are counted and entries become Key/Value tables under section headings; section-less files show one table. `.env` reads `KEY=value`, optional `export`, quoted values (including multiline double/single-quoted values) and unquoted ` #` comments (a `#` right after whitespace following `=` is a comment while `KEY=#value` stays literal); `.properties` follows Java line continuations, `=`, `:` or whitespace separators and escapes (`\uXXXX` too, reporting the physical line and column of a bad escape); INI/conf accept `[section]` headings (a `#` or `;` comment may follow one), `#`/`;` comments and `=`, `:` or whitespace separators with literal values. A key may hold spaces: in `.ini` the first `=` or `:` ends it, and whitespace where there is neither, where a `:` has no space beside it (`time 12:30`, `path C:\x`), or where an `=` without one follows a name with `_` or has more pairs after it (an Ansible host, `node1 ansible_host=10.0.0.1 ip=10.0.0.2`); in `.conf`, where whitespace often parts key and value, the first separator wins, so `args --mode=prod` keeps its `=`, unless plain words stand before an `=` with a space beside it (`server string = Samba`). Where the first word names a secret (`token abc==`), it stays the key and the rest is masked. A line indented more than its key is more of the value, as Python's configparser reads `tox.ini`: comment lines inside are left out and empty lines kept. As `smb.conf` and `.gitconfig` indent keys too, after a value on the key's own line a heading or a pair with the same separator is a line of its own (`env[PATH] = x` too), unless that value is itself such a pair (`setenv = A = 1`; `A=1` without spaces only before a comma), or the pair stands in line with further lines or below a pair and is written unlike the key (`B=2` below `setenv = A=1`); and in `.conf` only a key with `=` goes on this way, not after an opening bracket. In `.conf` a final `\` joins the next line, as in a systemd unit, but not after a Windows folder (`C:\www\`, or `data\` with a key and its value on the next line), nor after a word alone. Keys whose lower-case tokens look secret-bearing (password, secret, token, credential, auth, cookie, session id, API/access/private/signing/`*_KEY` except public/structural keys such as `public_key` and `sort_key`, `requirepass`, `masterauth`, `psk`, `*_PAT`, webhook, and similar) or whose value holds a secret of its own (a URL with userinfo `scheme://user:pass@host`, up to the last `@` before the host so a password with `/`, `?`, `#` or `@` is covered, while an `@` in a path or query is not; a Slack or Discord webhook path; a connection-string `Password=`/`Pwd=` field; a PEM private key; a secret among an Ansible host's variables) show their value, or a value of several lines from the first line that may hold a secret, inside a closed `<details>` disclosure, masked until clicked (and not printed by the PDF path). That is a line that would be masked on its own, looks random (a long run of letters and digits, a UUID), or, unless it is an option, comes after a line that ends in a secret's name (`app --token`) or a comment that names one; also a password after a short option (`-pSECRET`, `-a`) and a lone word under a heading such as `[tokens]`. A lone short word that nothing marks as a secret is shown; package names (`google-auth`), `{env:TOKEN}` and the names in tox's `passenv` ask for no secret. A key that names several (`api_keys`, `tokens`) has its value of several lines masked whole, but not `keys` in the `[loggers]`, `[handlers]` and `[formatters]` of Python's logging. The masked value is still text in the page while collapsed, so anything that reads the page's text rather than what is shown (find in page, a future text export) can reach it; rendering it only on the click is a follow-up. An nginx `.conf` file (a block such as `server {`, its brace on the same line or the next, and most lines ending in `;`) or an Apache one (a known section such as `<VirtualHost>` or `<IfModule>`, and no XML start such as D-Bus's `session.conf` has) is shown as code instead, highlighted for nginx (no Apache grammar is bundled) and cut by `maxLines`. It shows no word that the table would not, apart from braces, plain tags and argument-less directives such as `internal;` or `server` above its `{`: comments are left out and counted (any `#` that starts a word counts as one, also in quotes; after code it leaves `# <not shown>`), and `<redacted>` stands for every value the table would mask, for what follows a secret-looking word to the end of its statement, and for a line without a key and a value, such as a line of a key; the view says so, and only Edit shows those. The table's names count here too, so `proxy_pass` and `fastcgi_pass` always show `<redacted>` for their address (the word "pass"), and Edit shows it. Every other format with blocks (HOCON, OpenVPN, BIND, HAProxy) stays a table. Secret detection is a linear scan, so a long key or value cannot stall the reader. Keys, values, section names and problem messages are escaped with `cellText` so data cannot create Markdown or HTML; malformed lines are counted with only the first 100 problems retained and listed with line and column in a Problems section (a problem never quotes the line, which may hold a secret), a file without a key and value on any line is an invalid document (first problem, then raw text with secret-looking values and quoted/continued secret lines redacted; `.properties` keys are read across continuation lines), and `maxRecords` (default 500 entries) and the value budget bound both stored entries and tables with `Showing X of Y entries.`; the values of several lines show at most `maxLines` lines between them (default 20,000; each at least one), with `Showing X of Y lines of values with several lines.`. Edit shows the source, which Save writes unchanged; HTML, source code, diffs, XML, subtitles, notebooks and config files have no copy menu (no values). Because the Library lists readable extensions inside agent folders (`.claude`, `.codex`, `.agent-harness`) as agent data, source, diff, config and other readable files there are listed too (`.env` has no extension for the scan); credential stores stay excluded. | D3 |

## Later, not in version 1

Changing a value from the readable view with a byte-exact write-back. More lenses (package
manifests, API and schema descriptions, test and scan reports). Sorting and filtering
tables. Marking what changed after a reload.
