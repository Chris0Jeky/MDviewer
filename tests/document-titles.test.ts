import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/app/settings";
import { readFrontMatter } from "../src/render/frontmatter";
import { createMarkdown, renderMarkdown } from "../src/render/markdown";
import cases from "./fixtures/document-titles.json";

/**
 * The Documents panel names a document without rendering it (`headings` in `src-tauri/src/search.rs`). This is
 * what the reader shows for the same texts; the Rust test `titles_are_what_the_reader_shows` reads the same file.
 */
describe("a document's title, as the reader shows it", () => {
  it.each(cases)("$why", ({ text, title }) => {
    const { body, frontMatter } = readFrontMatter(text);
    const named = frontMatter?.entries?.find((entry) => entry.key === "title")?.value;
    const page = document.createElement("div");
    page.innerHTML = renderMarkdown(createMarkdown(null, DEFAULT_SETTINGS), body).html;
    const heading = page.querySelector("h1, h2, h3, h4, h5, h6")?.textContent ?? "";
    expect((typeof named === "string" && named) || heading.replace(/\s+/g, " ").trim()).toBe(title);
  });
});
