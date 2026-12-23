/**
 * Mermaid diagram rendering — runs AFTER markdown render, BEFORE pagination.
 *
 * Mermaid is async (it lays out an SVG), so it must complete before Paged.js measures
 * heights or breaks would land in stale space. We render each block to a fixed-size SVG
 * (`useMaxWidth:false`) inside a `figure.mermaid-figure` (an atomic, break-inside:avoid
 * block). The library is lazy-imported on first use and initialized exactly once. A block
 * that fails to parse becomes a bordered placeholder that still shows its raw source, so a
 * single bad diagram never aborts the export.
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
      const { svg } = await mermaid.render(`mmd-${++diagramSerial}`, code);
      const figure = document.createElement("figure");
      figure.className = CLASSES.mermaidFigure;
      figure.innerHTML = sanitizeMermaidSvg(svg).html;
      host.replaceWith(figure);
      rendered++;
    } catch {
      const fig = document.createElement("figure");
      fig.className = CLASSES.mermaidFigure;
      fig.innerHTML = `<div class="diagram-error">⚠ Diagram failed to render</div><pre><code>${escapeHtml(
        code,
      )}</code></pre>`;
      host.replaceWith(fig);
      failed++;
    }
  }
  return { rendered, failed };
}
