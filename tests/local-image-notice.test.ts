// Regression test for #341 (relative local images must not trigger the "Blocked" notice).
import { describe, expect, it } from "vitest";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import { sanitizeRenderedHtml } from "../src/render/sanitize";
import { DEFAULT_SETTINGS } from "../src/app/settings";

function render(src: string): { html: string; warnings: Array<{ kind: string; message: string }> } {
  return renderMarkdown(createMarkdown(null, DEFAULT_SETTINGS), src);
}

function frag(html: string): HTMLElement {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div;
}

const security = <T extends { kind: string }>(w: T[]): T[] => w.filter((x) => x.kind === "security");

describe("#341: local images are not reported as blocked", () => {
  it("a relative image yields no security notice and keeps its local reference", () => {
    const result = render("![figure](img/a.png)\n");
    expect(security(result.warnings)).toEqual([]);
    const img = frag(result.html).querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("data-local-src")).toBe("img/a.png");
  });

  it("eight relative images: still no notice", () => {
    const src = Array.from({ length: 8 }, (_, i) => `![figure](img/fig${i + 1}.png)`).join("\n\n");
    const result = render(src);
    expect(security(result.warnings)).toEqual([]);
    const imgs = Array.from(frag(result.html).querySelectorAll("img"));
    expect(imgs).toHaveLength(8);
    imgs.forEach((img, i) => expect(img.getAttribute("data-local-src")).toBe(`img/fig${i + 1}.png`));
  });

  it("sanitizer: a relative img counts zero, a remote img still counts", () => {
    const local = sanitizeRenderedHtml('<p><img src="img/a.png" alt="x"></p>');
    expect(local.removedCount).toBe(0);
    expect(frag(local.html).querySelector("img")?.getAttribute("data-local-src")).toBe("img/a.png");

    const remote = sanitizeRenderedHtml('<p><img src="https://evil.test/a.png" alt="x"></p>');
    expect(remote.removedCount).toBeGreaterThan(0);
    expect(remote.html).not.toContain("evil.test");
  });

  it("guard: remote images are still blocked and reported", () => {
    const result = render("![x](https://evil.test/a.png)\n\n![y](img/b.png)\n");
    expect(result.html).not.toContain("evil.test");
    const sec = security(result.warnings);
    expect(sec).toHaveLength(1);
    expect(sec[0]!.message).toMatch(/\b1\b/);
  });

  it("guard: <script> is still removed and reported next to local images", () => {
    const result = render("![x](img/a.png)\n\n<script>alert(1)</script>\n\n![y](img/b.png)\n");
    expect(result.html.toLowerCase()).not.toContain("<script");
    expect(result.html).not.toContain("alert(1)");
    const sec = security(result.warnings);
    expect(sec).toHaveLength(1);
    expect(sec[0]!.message).toMatch(/\b1\b/);
  });

  it("guard: relative images never keep a live src", () => {
    const result = render("![x](img/a.png)\n");
    const img = frag(result.html).querySelector("img")!;
    expect(img.getAttribute("src") ?? "").not.toBe("img/a.png");
  });
});
