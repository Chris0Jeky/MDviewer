// Regression test for #343 (GitHub alert blockquotes render as callouts).
// Markup is not prescribed: any callout shape is accepted when the marker is gone, the
// element differs from a plain blockquote, and the type is discoverable in an attribute.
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
});

describe("#343: a quoted literal marker is not an alert", () => {
  for (const src of ["> \\[!NOTE]\n> Body\n", "> &#91;!NOTE]\n> Body\n"]) {
    it(`${JSON.stringify(src)} stays a plain blockquote with its text`, () => {
      const root = render(src);
      const block = blockContaining(root, "Body");
      expect(block.localName).toBe("blockquote");
      expect(block.attributes.length).toBe(0);
      expect(block.textContent).toContain("[!NOTE]");
    });
  }
});
