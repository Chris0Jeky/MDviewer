// Regression test for #343 (GitHub alert blockquotes render as callouts).
// Markup is not prescribed: any callout shape is accepted when the marker is gone, the
// element differs from a plain blockquote, and the type is discoverable in an attribute.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { DEFAULT_SETTINGS } from "../src/app/settings";

function render(src: string): HTMLElement {
  const { html } = renderMarkdown(createMarkdown(null, DEFAULT_SETTINGS), src);
  const div = document.createElement("div");
  div.innerHTML = html;
  return div;
}

/** The top-level rendered block that holds `text`. */
function blockContaining(root: HTMLElement, text: string): HTMLElement {
  const block = Array.from(root.children).find((el) => (el.textContent ?? "").includes(text));
  expect(block, `a block containing "${text}"`).toBeDefined();
  return block as HTMLElement;
}

function attributeValues(el: Element): string[] {
  const nodes = [el, ...Array.from(el.querySelectorAll("*"))];
  return nodes.flatMap((n) =>
    Array.from(n.attributes)
      .filter((a) => a.name === "class" || a.name === "role" || a.name.startsWith("data-"))
      .map((a) => a.value.toLowerCase()),
  );
}

function signature(el: Element): string {
  const attrs = Array.from(el.attributes).map((a) => `${a.name}=${a.value}`).sort().join(" ");
  return `${el.localName}[${attrs}]`;
}

const plainSignature = signature(blockContaining(render("> Body text here.\n"), "Body text here."));

describe("#343: GitHub alert blockquotes render as callouts", () => {
  for (const type of ["NOTE", "WARNING", "TIP"]) {
    it(`> [!${type}] becomes a ${type.toLowerCase()} callout`, () => {
      const body = `This plan was written by an agent (${type}).`;
      const root = render(`Intro.\n\n> [!${type}]\n> ${body}\n\nAfter.\n`);
      expect(root.textContent).not.toContain(`[!${type}]`);
      const block = blockContaining(root, body);
      expect(signature(block)).not.toBe(plainSignature);
      expect(attributeValues(block).some((v) => v.includes(type.toLowerCase()))).toBe(true);
      // Surrounding paragraphs are unaffected.
      expect(blockContaining(root, "Intro.").localName).toBe("p");
      expect(blockContaining(root, "After.").localName).toBe("p");
    });
  }

  it("multi-line alert keeps all of its body and inline markdown", () => {
    const root = render("> [!WARNING]\n> First **bold** line.\n> Second line.\n");
    expect(root.textContent).not.toContain("[!WARNING]");
    const block = blockContaining(root, "First bold line.");
    expect(block.textContent).toContain("Second line.");
    expect(block.querySelector("strong")?.textContent).toBe("bold");
  });

  it("guard: a plain blockquote is unchanged", () => {
    const root = render("> Just a quote.\n");
    const block = blockContaining(root, "Just a quote.");
    expect(block.localName).toBe("blockquote");
    expect(block.attributes.length).toBe(0);
    expect(block.querySelector("p")?.textContent).toBe("Just a quote.");
  });

  it("guard: a marker mid-quote is not an alert", () => {
    const root = render("> Some text\n> [!NOTE]\n");
    const block = blockContaining(root, "Some text");
    expect(block.localName).toBe("blockquote");
    expect(block.attributes.length).toBe(0);
  });
});

describe("#343: alert bodies keep their source lines (reader fields)", () => {
  it("each field in a marker-only-line alert is bound to its own source line", async () => {
    const { renderReaderDocument } = await import("../src/desktop/render");
    const { document: doc } = await renderReaderDocument("> [!NOTE]\n> status:: first\n> owner:: second\n", DEFAULT_SETTINGS);
    const fields = Array.from(doc.querySelectorAll(".am-field"));
    expect(fields.map((f) => [f.getAttribute("data-am-line"), f.querySelector(".am-field-value")?.textContent?.trim()])).toEqual([
      ["2", "first"],
      ["3", "second"],
    ]);
  });

  // The review's exact input: two fields with the same key must bind to lines 2 and 3.
  it("two same-key fields each bind to their own source line", async () => {
    const { renderReaderDocument } = await import("../src/desktop/render");
    const { document: doc } = await renderReaderDocument("> [!NOTE]\n> status:: first\n> status:: second\n", DEFAULT_SETTINGS);
    const fields = Array.from(doc.querySelectorAll(".am-field"));
    expect(fields.map((f) => [f.getAttribute("data-am-line"), f.querySelector(".am-field-value")?.textContent?.trim()])).toEqual([
      ["2", "first"],
      ["3", "second"],
    ]);
  });

  it("text on the marker line keeps the next line's field bound to that line", async () => {
    const { renderReaderDocument } = await import("../src/desktop/render");
    const { document: doc } = await renderReaderDocument("> [!NOTE] x\n> status:: y\n", DEFAULT_SETTINGS);
    const fields = Array.from(doc.querySelectorAll(".am-field"));
    expect(fields.map((f) => [f.getAttribute("data-am-line"), f.querySelector(".am-field-key")?.textContent, f.querySelector(".am-field-value")?.textContent?.trim()])).toEqual([
      ["2", "status", "y"],
    ]);
    expect(doc.querySelector("[data-alert]")?.textContent).toContain("x");
  });
});

/** Every alert in the rendered tree, as `kind: title | body text`. */
function alerts(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll("[data-alert]")).map((el) => {
    const title = el.querySelector(":scope > .callout-title")?.textContent ?? "";
    const body = Array.from(el.children).filter((c) => !c.classList.contains("callout-title"))
      .map((c) => c.textContent?.trim()).join(" | ");
    return `${el.getAttribute("data-alert")}: ${title} | ${body}`;
  });
}

describe("#343: alerts nest with other blocks", () => {
  it("an alert inside a plain quote converts only the inner quote", () => {
    const root = render("> > [!NOTE]\n> > inner\n>\n> outer\n");
    const outer = blockContaining(root, "inner");
    expect(outer.localName).toBe("blockquote");
    expect(outer.attributes.length).toBe(0);
    expect(alerts(root)).toEqual(["note: Note | inner"]);
    expect(outer.textContent).toContain("outer");
  });

  it("an alert containing a quote keeps the quote and closes after it", () => {
    const root = render("> [!TIP]\n> > quoted\n> > [!NOTE] not an alert: mid-quote\n>\n> tail\n\nAfter.\n");
    expect(alerts(root)).toHaveLength(1);
    const alert = root.querySelector("[data-alert]")!;
    expect(alert.getAttribute("data-alert")).toBe("tip");
    expect(alert.querySelector(":scope > blockquote")?.textContent).toContain("quoted");
    expect(alert.textContent).toContain("tail");
    expect(blockContaining(root, "After.").localName).toBe("p");
  });

  it("an alert inside a list item", () => {
    const root = render("- item\n\n  > [!WARNING]\n  > careful\n");
    expect(root.querySelector("li > [data-alert]")).not.toBeNull();
    expect(alerts(root)).toEqual(["warning: Warning | careful"]);
  });

  it("an alert containing a fenced code block", () => {
    const root = render("> [!NOTE]\n> ```\n> > [!TIP] code\n> ```\n> after\n");
    expect(alerts(root)).toHaveLength(1);
    const alert = root.querySelector("[data-alert]")!;
    expect(alert.querySelector("pre code")?.textContent).toBe("> [!TIP] code\n");
    expect(alert.textContent).toContain("after");
  });

  it("an alert inside a ::: container, and a container inside an alert", () => {
    const inside = render("::: tip\n> [!CAUTION]\n> body\n:::\n");
    expect(inside.querySelector(".callout-tip > [data-alert='caution']")).not.toBeNull();
    const around = render("> [!IMPORTANT]\n> ::: note\n> body\n> :::\n");
    expect(around.querySelector("[data-alert='important'] > .callout-note")?.textContent).toContain("body");
    expect(alerts(around)).toHaveLength(1);
  });

  it("each alert keeps its own title glyph rule (no descendant icon selectors)", () => {
    const css = readFileSync(resolve("src/styles/document.css"), "utf8");
    expect(css).not.toMatch(/\.callout-[a-z]+\s+\.callout-title/);
    for (const kind of ["note", "tip", "warning", "danger", "important", "caution"]) {
      expect(css).toContain(`.doc .callout-${kind} > .callout-title::before`);
    }
  });
});

describe("#343: many alerts parse in linear time", () => {
  it("20,000 alerts cost about what 20,000 plain quotes do", () => {
    // Measured before the single-pass rewrite: 4,125 ms against 146 ms (28x) at this size,
    // 22,811 ms against 464 ms at 50,000. A ratio, not a wall clock, so host load cancels.
    const md = createMarkdown(null, DEFAULT_SETTINGS);
    const best = (src: string): number => {
      let fastest = Infinity;
      for (let run = 0; run < 2; run++) {
        const started = performance.now();
        md.parse(src, {});
        fastest = Math.min(fastest, performance.now() - started);
      }
      return fastest;
    };
    const plain = best("> x\n\n".repeat(20000));
    const alerts = best("> [!NOTE]\n\n".repeat(20000));
    expect(alerts / plain).toBeLessThan(8);
  }, 60000);
});

describe("#343: a reference definition named like a marker stays the author's link", () => {
  it("[!NOTE]: /x then > [!NOTE] is a quoted link, not an alert", () => {
    const root = render("[!NOTE]: /x\n\n> [!NOTE]\n> body\n");
    expect(alerts(root)).toEqual([]);
    const block = blockContaining(root, "body");
    expect(block.localName).toBe("blockquote");
    expect(block.querySelector("a")?.getAttribute("href")).toBe("/x");
  });
});

describe("#343: a quoted literal marker is not an alert", () => {
  for (const src of ["> \\[!NOTE]\n> Body\n", "> &#91;!NOTE]\n> Body\n", "> [!NOTE\\]\n> Body\n", "> &#x5B;!NOTE&#93;\n> Body\n"]) {
    it(`${JSON.stringify(src)} stays a plain blockquote with its text`, () => {
      const root = render(src);
      const block = blockContaining(root, "Body");
      expect(block.localName).toBe("blockquote");
      expect(block.attributes.length).toBe(0);
      expect(block.textContent).toContain("[!NOTE]");
    });
  }
});
