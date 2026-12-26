// @vitest-environment node
import { describe, it, expect } from "vitest";
import { buildStylesheet } from "../src/paginate/cssBuilder";
import { DEFAULT_SETTINGS, MARGIN_MM, type Settings } from "../src/app/settings";

function css(patch: Partial<Settings> = {}): string {
  return buildStylesheet({ ...DEFAULT_SETTINGS, ...patch });
}

/** Normalize whitespace so assertions are insensitive to formatting choices. */
function squish(s: string): string {
  return s.replace(/\s+/g, " ").toLowerCase();
}

describe("cssBuilder: always-present dynamic scaffolding", () => {
  // Note: buildStylesheet concatenates the raw print.css base with the dynamic @page
  // block. Under Vitest (css:false) the `?raw` CSS import resolves empty, so these
  // assertions target only the DYNAMIC half that buildStylesheet always generates.
  // The static break-rule base (break-inside:avoid …) lives in print.css and is
  // verified to ship by the dom-contract test and exercised for real by the E2E suite.
  it("returns a non-trivial CSS string", () => {
    const out = css();
    expect(typeof out).toBe("string");
    expect(out.length).toBeGreaterThan(100);
  });

  it("includes an @page block", () => {
    expect(css()).toMatch(/@page\b/);
  });

  it("sets the doctitle named string from h1/h2 (string-set)", () => {
    const out = squish(css());
    expect(out).toContain("string-set:");
    expect(out).toContain("doctitle");
  });

  // UX-10: a bare string(doctitle) resolves to the `first` variant — the LAST assignment
  // made anywhere on the page. When the no-slice guarantee pushes a block onto a page
  // where a new heading also starts, that names the wrong section. The `start` variant
  // (supported by the bundled Paged.js content parser) reads the value in effect at the
  // page's start, which is the section the pushed content actually belongs to.
  it("reads the running title with the `start` variant, not the default `first`", () => {
    const out = squish(css());
    expect(out).toContain("string(doctitle, start)");
    expect(out).not.toMatch(/string\(doctitle\)/);
  });
});

// BUG-9: the `@page :first` blanking used to be unconditional, so a document with no
// title page silently lost page 1's header and page number with no control to explain
// it. Both directions are pinned here so the gate can't regress to a constant.
describe("cssBuilder: title-page toggle", () => {
  it("suppresses page-1 header/footer chrome when titlePage is true", () => {
    expect(squish(css({ titlePage: true }))).toContain("@page :first");
  });

  it("omits the @page :first block entirely when titlePage is false", () => {
    expect(squish(css({ titlePage: false }))).not.toContain("@page :first");
  });

  it("keeps the page counter in both modes (page 1 always counts)", () => {
    for (const titlePage of [true, false]) {
      const out = squish(css({ titlePage, showPageNumbers: true }));
      expect(out).toContain("counter(page)");
      // A counter-reset would renumber the document; the toggle only blanks chrome.
      expect(out).not.toContain("counter-reset: page");
    }
  });

  it("still emits the ordinary @page block and running title when titlePage is false", () => {
    const out = squish(css({ titlePage: false }));
    expect(out).toMatch(/@page\s*\{/);
    expect(out).toContain("string(doctitle, start)");
  });

  it("declares the @footnote area rule", () => {
    expect(squish(css())).toContain("@footnote");
  });

  // Paged.js discovers footnotes by walking the declarations of the stylesheets passed
  // to previewer.preview(). document.css is a global app import Paged.js never sees, so
  // the float MUST be emitted here or every note renders inline and the @footnote area
  // stays empty (BUG-2).
  it("emits float: footnote for the inline footnote span so Paged.js can find it", () => {
    const out = squish(css());
    expect(out).toContain("float: footnote");
    expect(out).toContain(".doc .footnote");
  });

  // Paged.js lifts the note out of `.doc`, so document.css's typography no longer
  // reaches it — the generated sheet has to restate it for .pagedjs_footnote_area.
  it("restates document typography for the Paged.js footnote area", () => {
    const out = squish(css({ docFont: "slab", fontSizePt: 12 }));
    expect(out).toContain(".pagedjs_footnote_area");
    expect(out).toContain("roboto slab");
    expect(out).toMatch(/font-size:\s*10\.20pt/);
  });

  it("tracks the docFont setting in the footnote area", () => {
    expect(squish(css({ docFont: "sans" }))).toContain("inter");
    expect(squish(css({ docFont: "serif" }))).toContain("source serif 4");
  });

  it("keeps the footnote float rule regardless of unrelated settings", () => {
    for (const patch of [
      { showToc: false },
      { showPageNumbers: false },
      { showLineNumbers: true },
      { paperSize: "letter" as const },
    ]) {
      expect(squish(css(patch))).toContain("float: footnote");
    }
  });
});

describe("cssBuilder: paper size", () => {
  it("emits A4 size when paperSize is a4", () => {
    expect(squish(css({ paperSize: "a4" }))).toMatch(/size:\s*a4/);
  });

  it("emits letter size when paperSize is letter", () => {
    expect(squish(css({ paperSize: "letter" }))).toMatch(/size:\s*letter/);
  });
});

describe("cssBuilder: margins", () => {
  it("emits the millimetre margin for the chosen preset", () => {
    for (const preset of ["narrow", "normal", "wide"] as const) {
      const out = squish(css({ margins: preset }));
      expect(out).toContain(`margin: ${MARGIN_MM[preset]}mm`);
    }
  });

  it("a different preset changes the emitted margin value", () => {
    const narrow = squish(css({ margins: "narrow" }));
    const wide = squish(css({ margins: "wide" }));
    expect(narrow).not.toBe(wide);
    expect(narrow).toContain(`${MARGIN_MM.narrow}mm`);
    expect(wide).toContain(`${MARGIN_MM.wide}mm`);
  });
});

describe("cssBuilder: running header toggle", () => {
  it("includes the running-header content when runningHeader is non-empty", () => {
    const out = css({ runningHeader: "Quarterly Report" });
    expect(out).toContain("Quarterly Report");
    // header content lives in an @top running region
    expect(squish(out)).toMatch(/@top-(left|center|right)/);
  });

  it("omits running-header content when runningHeader is empty", () => {
    const out = css({ runningHeader: "" });
    expect(out).not.toContain("Quarterly Report");
  });

  it("escapes/embeds arbitrary header text without breaking the block", () => {
    const out = css({ runningHeader: "A & B: draft" });
    expect(out).toContain("A & B: draft");
    expect(out).toMatch(/@page\b/);
  });
});

describe("cssBuilder: page numbers toggle", () => {
  it("emits counter(page)/counter(pages) when showPageNumbers is true", () => {
    const out = squish(css({ showPageNumbers: true }));
    expect(out).toContain("counter(page)");
    expect(out).toContain("counter(pages)");
  });

  it("omits the page-number counter when showPageNumbers is false", () => {
    const out = squish(css({ showPageNumbers: false }));
    expect(out).not.toContain("counter(pages)");
  });
});

describe("cssBuilder: TOC page-number toggle", () => {
  // Paged.js's TargetCounters handler re-styles every page after each page when any
  // target-counter() is present (#202); the number comes from data-page instead.
  it("emits no target-counter rule, so Paged.js skips its per-page counter pass", () => {
    expect(squish(css({ showToc: true }))).not.toContain("target-counter");
    expect(squish(css({ showToc: false }))).not.toContain("target-counter");
  });

  it("leaves the TOC number to document.css when showToc is true", () => {
    const out = squish(css({ showToc: true }));
    expect(out).not.toMatch(/a\.toc-link::after/);
  });

  it("hides the TOC number when showToc is false", () => {
    const out = squish(css({ showToc: false }));
    expect(out).toContain("nav.toc a.toc-link::after { content: none; }");
  });
});

describe("cssBuilder: line-numbers toggle", () => {
  it("emits line-number CSS when showLineNumbers is true", () => {
    const out = squish(css({ showLineNumbers: true }));
    expect(out).toContain("with-line-numbers");
  });

  it("omits line-number CSS when showLineNumbers is false", () => {
    const out = squish(css({ showLineNumbers: false }));
    expect(out).not.toContain("with-line-numbers");
  });
});

describe("cssBuilder: determinism", () => {
  it("is a pure function of settings (same input -> identical output)", () => {
    const s: Partial<Settings> = { paperSize: "letter", margins: "wide", showToc: false };
    expect(css(s)).toBe(css(s));
  });
});
