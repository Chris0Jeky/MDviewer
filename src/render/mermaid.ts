/**
 * Mermaid diagram rendering — runs AFTER markdown render, BEFORE pagination.
 *
 * Mermaid is async (it lays out an SVG), so it must complete before Paged.js measures
 * heights or breaks would land in stale space. We render each block to a fixed-size SVG
 * (`useMaxWidth:false`) inside a `figure.mermaid-figure` (an atomic, break-inside:avoid
 * block). The library is lazy-imported on first use and initialized exactly once. A block
 * that fails to parse becomes a bordered placeholder with the parser's reason and the raw source,
 * so a single bad diagram never aborts the export.
 */

import { CLASSES } from "../app/dom";
import { sanitizeMermaidSvg } from "./sanitize";

export type MermaidTheme = "default" | "dark" | "neutral" | "forest" | "base";

let initialized = false;

/** Escape raw diagram source for safe embedding in the failure placeholder. */
function escapeHtml(s: string): string {
  return s.replace(/[&<>]/g, (c) => {
    if (c === "&") return "&amp;";
    if (c === "<") return "&lt;";
    return "&gt;";
  });
}

/** Diagrams whose grammar has no `title` line, so there it is a node or a commit called "title". */
const UNTITLED = /^(?:flowchart|class|state|er$|mindmap|git|block|architecture|kanban)/;

/** A YAML value on one line without its quotes. In code, since a pattern for it is quadratic on a long run of spaces. */
function unquoted(value = ""): string {
  const text = value.trim();
  return text.length > 2 && /["']/.test(text[0]!) && text.endsWith(text[0]!) ? text.slice(1, -1) : text;
}

/** What a screen reader calls a diagram: its `accTitle`, its title, or its kind ("Flowchart diagram"). */
function diagramName(code: string, type = "", accTitle?: string | null): string {
  if (accTitle?.trim()) return accTitle.trim();
  const front = /^\s*---[ \t]*\n([^]*?)\n[ \t]*---/.exec(code);
  // YAML may also put the title on the lines below: `title: |`.
  const below = /^title:[ \t]*[|>][-+\d]*[ \t]*((?:\n[ \t]+\S.*)*)/m.exec(front?.[1] ?? "");
  const title = (below ? below[1]!.trim().replace(/\s+/g, " ") : unquoted(/^title:[ \t]*(\S.*)$/m.exec(front?.[1] ?? "")?.[1]))
    || (UNTITLED.test(type) ? undefined
      : /^[ \t]*(?:pie[ \t]+(?:showData[ \t]+)?)?title(?:[ \t]*:|[ \t])[ \t]*(\S.*)$/m.exec(code.slice(front?.[0].length ?? 0))?.[1]);
  if (title) return title.trim();
  const kind = type.replace(/-\w+$/, "").replace(/Diagram$/, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  if (!kind) return "Diagram";
  return `${kind.length < 3 ? kind.toUpperCase() : kind[0]!.toUpperCase() + kind.slice(1)} diagram`;
}

/**
 * Render every Mermaid block under `root` in place. Returns counts so the caller can decide
 * whether to surface a "N diagrams failed" warning. Idempotent on already-rendered docs: Mermaid's
 * own SVG root carries `class="mermaid"`, so nothing inside an `<svg>` counts as a source.
 */
let diagramSerial = 0;

export async function renderAllMermaid(
  root: ParentNode,
  theme: MermaidTheme = "default",
): Promise<{ rendered: number; failed: number }> {
  const blocks = Array.from(
    root.querySelectorAll<HTMLElement>(
      "pre > code.language-mermaid, code.language-mermaid, .mermaid",
    ),
  ).filter((el) => !el.closest("svg"));
  if (blocks.length === 0) return { rendered: 0, failed: 0 };

  const mermaid = (await import("mermaid")).default;
  if (!initialized) {
    // The overrides below keep Mermaid 11/12's fonts, text metrics and limits where 13 moved its
    // defaults: diagram geometry feeds page breaking.
    // Mermaid 13 draws labels only as SVG <text> (no <foreignObject>, which DOMPurify removes,
    // unless an HTML-labels plugin is registered; none is).
    mermaid.initialize({
      startOnLoad: false,
      // Mermaid 13 gave the names "default" and "dark" to new themes; the old ones are "classic*".
      theme: theme === "default" ? "classic" : theme === "dark" ? "classic-dark" : theme,
      securityLevel: "strict",
      // 13's defaults are another font, straight edges with rounded corners and 5,000 edges.
      fontFamily: '"trebuchet ms", verdana, arial, sans-serif',
      curve: "basis",
      maxEdges: 500,
      // Literal colours, not var()/color-mix(): the SVG must paint the same in the raster export
      // and no page variable may restyle it.
      output: { cssVariables: false },
      // Text metrics of Mermaid 11: 13 wraps at 120px and floors nodes at 120px wide.
      flowchart: { useMaxWidth: false, wrappingWidth: 200, minNodeWidth: 0 },
      state: { wrappingWidth: 200, minNodeWidth: 0 },
    });
    initialized = true;
  }

  let rendered = 0;
  let failed = 0;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    // For a fenced ```mermaid block the source is a <code> inside <pre>; replace the <pre>.
    const host = block.tagName === "CODE" ? (block.closest("pre") ?? block) : block;
    const code = block.textContent ?? "";
    try {
      // Unique per page, not per run: block patching keeps earlier figures beside new ones, and
      // shared SVG ids would point their markers and gradients at the wrong diagram.
      const { svg, diagramType } = await mermaid.render(`mmd-${++diagramSerial}`, code);
      const figure = document.createElement("figure");
      figure.className = CLASSES.mermaidFigure;
      figure.innerHTML = sanitizeMermaidSvg(svg).html;
      // Mermaid makes the SVG one image (role="img") but names it only from `accTitle`.
      figure.querySelector("svg")?.setAttribute("aria-label",
        diagramName(code, diagramType, figure.querySelector("svg > title")?.textContent));
      host.replaceWith(figure);
      rendered++;
    } catch (error) {
      const fig = document.createElement("figure");
      fig.className = CLASSES.mermaidFigure;
      fig.innerHTML = `<div class="diagram-error">⚠ Diagram failed to render</div><pre><code>${escapeHtml(
        code,
      )}</code></pre>`;
      // The first line says what is wrong and where; the rest quotes the source and lists tokens.
      const reason = (error instanceof Error ? error.message : String(error)).trim().split("\n", 1)[0]!;
      if (reason) fig.firstElementChild!.append(`: ${reason.length > 300 ? `${reason.slice(0, 300)}…` : reason}`);
      host.replaceWith(fig);
      failed++;
    }
  }
  return { rendered, failed };
}
