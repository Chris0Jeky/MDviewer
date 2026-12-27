/**
 * Builds the complete stylesheet string handed to Paged.js `preview()`.
 *
 * The result is two parts concatenated:
 *   1. `print.css` (raw-imported) — the STATIC paged-media break rules that never
 *      depend on settings (break-inside:avoid, box-decoration-break:clone, orphans/
 *      widows, thead repeat, headings keep-with-next, katex-display, figures…).
 *   2. A DYNAMIC `@page` block generated from the current Settings — paper size,
 *      margin, optional running header, optional page-number counter, the @footnote
 *      float area, h1/h2 string-set for the running document title, and the
 *      settings-gated TOC page-number and line-number rules.
 *
 * Keeping the dynamic half here (and the static half in print.css) means a settings
 * change only re-generates this string; the break rules are stable and cached.
 */

import type { Settings } from "../app/settings";
import { DOC_FONT_STACKS, MARGIN_MM } from "../app/settings";
import { CLASSES } from "../app/dom";
import printBase from "../styles/print.css?raw";
import { measurePageArea } from "./measure";

/** Map the paper-size setting to the CSS `@page { size }` keyword. */
function pageSizeKeyword(paperSize: Settings["paperSize"]): string {
  return paperSize === "letter" ? "letter" : "A4";
}

/** Shared running-header/footer typography. */
const MARGIN_BOX_FONT = "font: 9pt/1 system-ui, sans-serif; color: #6b7280;";

/** CSS string-escape a user-provided running-header value for use in `content:`. */
function cssString(value: string): string {
  // Escape CSS string delimiters and line breaks; the space terminates the hex escape.
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r\n|[\n\r]/g, "\\A ");
  // Any other control character as a hex escape too: a raw form feed (common in text copied
  // from a PDF) is a newline to CSS, which ends the string and drops every rule after it.
  return Array.from(escaped, (char) => {
    const code = char.codePointAt(0)!;
    return code < 0x20 || code === 0x7f ? `\\${code.toString(16)} ` : char;
  }).join("");
}

export function buildStylesheet(settings: Settings): string {
  const size = pageSizeKeyword(settings.paperSize);
  const marginMm = MARGIN_MM[settings.margins];

  const header = settings.runningHeader.trim();
  const hasHeader = header.length > 0;

  // --- Named @page margin boxes ---------------------------------------------
  const topLeft = hasHeader
    ? `  @top-left { content: "${cssString(header)}"; ${MARGIN_BOX_FONT} }\n`
    : "";

  // The right header always shows the running document title (h1/h2 string-set).
  //
  // The `start` variant is load-bearing, not decoration (UX-10). A bare `string(name)`
  // resolves to the `first` variant: the value of the LAST string-set assignment made
  // anywhere on the page. When the no-slice guarantee pushes a tall block onto the next
  // page and a new h1/h2 also starts there, `first` labels the pushed content with the
  // NEW section — a heading it does not belong to. `start` resolves to the value in
  // effect at the START of the page, i.e. the section the pushed content came from,
  // which is what a running header is supposed to name.
  const topRight = `  @top-right { content: string(doctitle, start); ${MARGIN_BOX_FONT} }\n`;

  const bottomCenter = settings.showPageNumbers
    ? `  @bottom-center { content: counter(page) " / " counter(pages); ${MARGIN_BOX_FONT} }\n`
    : "";

  // Footnote float area lives at the bottom of each page; markdown-it footnotes are
  // transformed into inline `.footnote` spans by buildSource.ts and floated by
  // `footnoteFloatRule` below.
  const footnoteArea =
    "  @footnote {\n" +
    "    float: bottom;\n" +
    "    border-top: 0.5pt solid #d1d5db;\n" +
    "    margin-top: 6pt;\n" +
    "    padding-top: 4pt;\n" +
    "  }\n";

  const pageBlock =
    `@page {\n` +
    `  size: ${size};\n` +
    `  margin: ${marginMm}mm;\n` +
    topLeft +
    topRight +
    bottomCenter +
    footnoteArea +
    `}\n`;

  // Optional title-page convention: blank the header/footer chrome on page 1.
  //
  // This used to be unconditional, which reads as a defect to anyone whose document has
  // no title page — page 1 silently loses its page number and running header with no
  // control to explain why (BUG-9). It is now a setting, defaulting to `true` so the
  // established behavior is preserved.
  //
  // `counter(page)` is untouched either way: page 1 still counts, so page 2 shows "2 / n"
  // whether or not its own chrome was suppressed. No counter-reset is needed or wanted.
  const firstPageBlock = settings.titlePage
    ? `@page :first {\n` +
      `  @top-left { content: none; }\n` +
      `  @top-right { content: none; }\n` +
      `  @bottom-center { content: none; }\n` +
      `}\n`
    : "";

  // Running document title: every h1/h2 sets string(doctitle); @top-right reads it.
  const stringSet = `h1, h2 { string-set: doctitle content(text); }\n`;

  // THE footnote float rule. Paged.js discovers footnotes by walking the declarations of
  // the stylesheets handed to `previewer.preview()` — it never sees the app's globally
  // imported document.css. So `float: footnote` MUST be emitted here or the notes stay
  // inline and the @footnote area above renders empty. (The same holds for every other
  // Paged.js-interpreted property: string-set, footnote-*.)
  //
  // Paged.js injects its own numbered call glyph (`[data-footnote-call]::after`) next to
  // each relocated note. markdown-it-footnote already rendered the visible `[n]` link at
  // the call site, so suppress the duplicate; Paged.js still increments the counter and
  // still numbers the note itself at the page foot via `[data-footnote-marker]::marker`.
  const footnoteFloatRule =
    `.${CLASSES.doc} .${CLASSES.footnote} {\n` +
    `  float: footnote;\n` +
    `  footnote-display: block;\n` +
    `  font-size: 0.85em;\n` +
    `  color: #4b5563;\n` +
    `}\n` +
    `.pagedjs_area [data-footnote-call]::after { content: none; }\n` +
    // Paged.js lifts each note OUT of `.doc` (into .pagedjs_footnote_area, a sibling of
    // the page content), so neither document.css's `.doc .footnote` typography nor the
    // `--doc-*` custom properties reach it any more. Restate what a page-foot note needs
    // so it matches the body text it belongs to instead of falling back to the app chrome
    // font at full size.
    `.pagedjs_footnote_area {\n` +
    `  font-family: ${DOC_FONT_STACKS[settings.docFont]};\n` +
    `  font-size: ${(settings.fontSizePt * 0.85).toFixed(2)}pt;\n` +
    `  line-height: 1.45;\n` +
    `  color: #4b5563;\n` +
    `}\n`;

  // --- Settings-gated content rules -----------------------------------------
  // TOC page numbers. The shown number is document.css's `attr(data-page)`, which
  // `fillTocPageNumbers` writes from each target's page once layout ends. No
  // `target-counter` is emitted: Chromium drops the `leader()`/`target-counter()`
  // declaration, so it never showed, yet Paged.js's TargetCounters handler re-queried
  // and re-styled every page after each page laid out (O(links x pages), about a fifth
  // of the CPU of a 500 kB pagination, #202). Toggling the TOC off hides the number.
  const tocRule = settings.showToc
    ? ""
    : `nav.${CLASSES.toc} a.${CLASSES.tocLink}::after { content: none; }\n`;

  // CSS-counter line numbers in code. The Shiki transformer adds `.with-line-numbers`
  // to the <pre>; here we drive the per-line counter so it works in the paged output.
  const lineNumbersRule = settings.showLineNumbers
    ? `.${CLASSES.withLineNumbers} code { counter-reset: shiki-line; }\n` +
      `.${CLASSES.withLineNumbers} code .line::before {\n` +
      `  counter-increment: shiki-line;\n` +
      `  content: counter(shiki-line);\n` +
      `  display: inline-block;\n` +
      `  width: 2.5em;\n` +
      `  margin-right: 1em;\n` +
      `  text-align: right;\n` +
      `  color: #9ca3af;\n` +
      `  -webkit-user-select: none;\n` +
      `  user-select: none;\n` +
      `}\n`
    : "";

  // Media cannot split, so an image or diagram taller than the page area could never be
  // placed whole (Tier 4 for unsplittable media). Cap it to the page height, leaving room
  // for a caption and the figure margins; both are `height: auto`, so the aspect ratio holds.
  const mediaCapRule =
    `.${CLASSES.doc} img, .${CLASSES.doc} figure.mermaid-figure svg {\n` +
    `  max-height: calc(${measurePageArea(settings).heightPx.toFixed(1)}px - 4em);\n` +
    `  object-fit: contain;\n` +
    `}\n`;

  return (
    `${printBase}\n` +
    pageBlock +
    mediaCapRule +
    firstPageBlock +
    stringSet +
    footnoteFloatRule +
    tocRule +
    lineNumbersRule
  );
}
