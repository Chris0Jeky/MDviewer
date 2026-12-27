import { afterEach, describe, expect, it } from "vitest";
import { renderAllMermaid } from "../src/render/mermaid";

// The real library: its SVG and its error messages are what this is about (mermaid.test.ts mocks it).
afterEach(() => document.body.replaceChildren());

async function figure(source: string): Promise<HTMLElement> {
  const root = document.createElement("div");
  const code = document.createElement("code");
  code.className = "language-mermaid";
  code.textContent = source;
  root.append(code);
  document.body.append(root);
  await renderAllMermaid(root);
  return root.querySelector("figure")!;
}

describe("Mermaid diagrams for screen readers", () => {
  it.each([
    ["graph TD\n A[Start]-->B", "Flowchart diagram"],
    ["graph TD\n accTitle: Order flow\n accDescr: From cart to door\n A-->B", "Order flow"],
    ["---\ntitle: \"Sign in\"\n---\ngraph TD\n A-->B", "Sign in"],
    ["---\ntitle: |\n  Sign in\n  or out\nconfig:\n  theme: base\n---\ngraph TD\n A-->B", "Sign in or out"],
    ["---\ntitle: >-\n  Sign in\n---\nsequenceDiagram\n A->>B: hi", "Sign in"],
    ["---\ntitle: |\n---\ngraph TD\n A-->B", "Flowchart diagram"],
    ["---\ntitle: \"|\"\n---\ngraph TD\n A-->B", "|"],
    ["graph TD\n title --> B", "Flowchart diagram"],
    ["pie showData title Pets\n \"a\" : 1", "Pets"],
    ["gantt\n title Plan <b>1</b>\n dateFormat YYYY-MM-DD\n section S\n T1 :a1, 2024-01-01, 3d", "Plan <b>1</b>"],
    ["sequenceDiagram\n title: Greeting\n A->>B: hi", "Greeting"],
    ["sequenceDiagram\n A->>B: hi", "Sequence diagram"],
    ["erDiagram\n A ||--o{ B : has", "ER diagram"],
    ["stateDiagram-v2\n [*] --> A", "State diagram"],
  ])("names %j", async (source, name) => {
    const svg = (await figure(source)).querySelector("svg")!;
    expect(svg.getAttribute("role")).toBe("img");
    expect(svg.getAttribute("aria-label")).toBe(name);
    // Where Mermaid names the image itself, that name wins in a browser: it has to be there and say the same.
    const by = svg.getAttribute("aria-labelledby");
    if (by) expect(svg.querySelector(`[id="${by}"]`)?.textContent).toBe(name);
  });

  it("names a diagram with a very long run of spaces in its title without a pause", async () => {
    const started = performance.now();
    await figure(`---\ntitle: a${" ".repeat(45_000)}b\n---\ngraph TD\n A-->B`);
    expect(performance.now() - started).toBeLessThan(2_500); // the pattern before took 5 s here; Mermaid refuses more than 50,000 characters
  });

  it("says in one line why a diagram failed, as text, above its source", async () => {
    const failed = await figure("graph TD\n A-->end");
    const error = failed.querySelector(".diagram-error")!;
    expect(error.textContent).toMatch(/^⚠ Diagram failed to render: Error at line 2, column \d+: Expected a node id, got `end`/);
    expect(error.textContent).not.toContain("\n");
    expect(failed.querySelector(".diagram-error + pre")?.textContent).toBe("graph TD\n A-->end");

    const hostile = await figure(`<img src=x onerror=alert(1)>${"x".repeat(5_000)}`);
    expect(hostile.querySelector("img")).toBeNull();
    expect(hostile.querySelector(".diagram-error")!.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(hostile.querySelector(".diagram-error")!.textContent.length).toBeLessThan(400);
  });
});
