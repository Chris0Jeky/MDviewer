import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { indexSourceRefs } from "../src/paginate/handler";

// Paged.js 0.4.3 `findRef` (src/utils/dom.js), copied because the package does not
// export it. The first test fails if the installed Paged.js stops reading indexOfRefs.
function findRef(
  ref: string,
  doc: ParentNode & { indexOfRefs?: Record<string, Element> },
  forceQuery = false,
) {
  if (!forceQuery && doc.indexOfRefs && doc.indexOfRefs[ref])
    return doc.indexOfRefs[ref];
  return doc.querySelector(`[data-ref='${ref}']`);
}

type Indexed = DocumentFragment & { indexOfRefs?: Record<string, Element> };

function source(html: string): Indexed {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.content as Indexed;
}

const HTML =
  `<section data-ref="a"><h1 data-ref="b">Title</h1><p data-ref="c">One <em data-ref="d">two</em></p></section>` +
  `<p>no ref</p><div data-ref="e"><span data-ref="f">x</span></div>`;

describe("indexSourceRefs (#202)", () => {
  it("relies on the lookup the installed Paged.js actually performs", () => {
    const dom = readFileSync("node_modules/pagedjs/src/utils/dom.js", "utf8");
    expect(dom).toContain(
      "if (!forceQuery && doc.indexOfRefs && doc.indexOfRefs[ref]) {",
    );
    expect(dom).toContain("return doc.indexOfRefs[ref];");
    expect(dom).toContain("return doc.querySelector(`[data-ref='${ref}']`);");
    const layout = readFileSync(
      "node_modules/pagedjs/src/chunker/layout.js",
      "utf8",
    );
    expect(layout).toContain("findElement(renderedNode, source)");
  });

  it("indexes every [data-ref] element of the parsed source", () => {
    const parsed = source(HTML);
    indexSourceRefs(parsed);
    expect(Object.keys(parsed.indexOfRefs ?? {}).sort()).toEqual([
      "a",
      "b",
      "c",
      "d",
      "e",
      "f",
    ]);
  });

  it("makes Paged.js's findRef return what its querySelector fallback returns", () => {
    const parsed = source(HTML);
    const byQuery = ["a", "b", "c", "d", "e", "f"].map((ref) =>
      findRef(ref, parsed),
    );
    indexSourceRefs(parsed);
    const byIndex = ["a", "b", "c", "d", "e", "f"].map((ref) =>
      findRef(ref, parsed),
    );
    expect(byIndex).toEqual(byQuery);
    for (const [i, el] of byIndex.entries()) expect(el).toBe(byQuery[i]);
  });

  it("keeps the first element in document order when a ref repeats, as querySelector does", () => {
    const parsed = source(
      `<p data-ref="x" id="first"></p><p data-ref="x" id="second"></p>`,
    );
    indexSourceRefs(parsed);
    expect(findRef("x", parsed)?.id).toBe("first");
    expect(findRef("x", parsed)).toBe(parsed.querySelector(`[data-ref='x']`));
  });

  it("leaves an unknown ref to Paged.js's querySelector fallback", () => {
    const parsed = source(HTML);
    indexSourceRefs(parsed);
    expect(findRef("missing", parsed)).toBeNull();
  });
});
