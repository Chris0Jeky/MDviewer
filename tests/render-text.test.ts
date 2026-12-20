import { describe, it, expect } from "vitest";
import { dataDocumentKind, prepareRenderText, renderTextOf, showAllOf, showMoreOf } from "../src/app/renderText";
import { isMarkdownFile } from "../src/app/input";

describe("renderTextOf, the one seam from document text to render text", () => {
  it("leaves Markdown as written", () => {
    expect(renderTextOf("notes.md", "# Hi\n")).toEqual({ text: "# Hi\n", data: null });
    expect(renderTextOf("Untitled.md", "")).toEqual({ text: "", data: null });
  });

  it("derives the readable view for a data document and keeps nothing else", () => {
    const view = renderTextOf("config.json", '{"name": "demo", "port": 8080}');
    expect(view.data?.kind).toBe("json");
    expect(view.data?.label).toBe("JSON");
    expect(view.text).toContain("# config\\.json"); // the title is escaped like every value
    expect(view.text).toContain("demo");
    expect(view.text).toContain("8080");
  });

  it("shows plain text literally, never as Markdown", () => {
    const view = renderTextOf("notes.txt", "# not a heading\n- [ ] not a task\n");
    expect(view.data?.label).toBe("Plain text");
    expect(view.text).toMatch(/```+\n# not a heading\n- \[ \] not a task\n```+/);
  });

  it("scales the budget for Show more and lifts it for Show all", () => {
    const text = Array.from({ length: 700 }, (_, index) => JSON.stringify({ n: index })).join("\n");
    expect(renderTextOf("log.jsonl", text).data?.readable.truncated).toBe(true);
    showMoreOf("log.jsonl");
    expect(renderTextOf("log.jsonl", text).data?.readable.truncated).toBe(false);
    const more = Array.from({ length: 3000 }, (_, index) => JSON.stringify({ n: index })).join("\n");
    expect(renderTextOf("big.jsonl", more).data?.readable.truncated).toBe(true);
    showAllOf("big.jsonl");
    expect(renderTextOf("big.jsonl", more).data?.readable.truncated).toBe(false);
  });

  it("opens every format src/data reads", async () => {
    expect(["a.json", "a.jsonc", "a.jsonl", "a.ndjson", "a.txt", "a.log"].map(dataDocumentKind)).toEqual(["json", "json", "jsonl", "jsonl", "text", "text"]);
    expect(["a.yaml", "a.yml", "a.toml", "a.csv", "a.tsv"].map(dataDocumentKind)).toEqual(["yaml", "yaml", "toml", "csv", "csv"]);
    expect(["a.html", "a.htm", "a.ts", "a.py", "a.diff", "a.patch"].map(dataDocumentKind))
      .toEqual(["html", "html", "code", "code", "diff", "diff"]);
    expect(["a.xml", "a.srt", "a.vtt", "a.ipynb"].map(dataDocumentKind)).toEqual(["xml", "subtitle", "subtitle", "notebook"]);
    expect(["a.env", ".env", "a.ini", "a.properties", "a.conf"].map(dataDocumentKind)).toEqual(["config", "config", "config", "config", "config"]);
    expect(["a.md", "a.svg", "a"].map(dataDocumentKind)).toEqual([null, null, null]);
    const notebook = renderTextOf("demo.ipynb", '{"nbformat": 4, "metadata": {"language_info": {"name": "python"}}, "cells": [{"cell_type": "code", "execution_count": 2, "source": "print(1)", "outputs": []}]}');
    expect(notebook.data?.kind).toBe("notebook");
    expect(notebook.data?.label).toBe("Jupyter Notebook");
    expect(notebook.text).toContain("**In [2]** · python");
    const config = renderTextOf("app.ini", "port = 8080\npassword = supersecret\n");
    expect(config.data?.kind).toBe("config");
    expect(config.data?.label).toBe("Config");
    expect(config.text).toContain("| Key | Value |");
    expect(config.text).toContain("| password | <details><summary>Show value</summary>supersecret</details> |");
    const code = renderTextOf("app.ts", "export const answer = 42;\n");
    expect(code.data?.kind).toBe("code");
    expect(code.data?.label).toBe("Source code");
    expect(code.text).toContain("```typescript\nexport const answer = 42;\n```");
    const diff = renderTextOf("fix.patch", "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n");
    expect(diff.data?.kind).toBe("diff");
    expect(diff.data?.label).toBe("Diff");
    expect(diff.text).toContain("1 file");
    await expect(prepareRenderText("app.ts")).resolves.toBeUndefined();
    await expect(prepareRenderText("fix.patch")).resolves.toBeUndefined();
    expect(isMarkdownFile("data.json", "application/json")).toBe(true);
    expect(isMarkdownFile("notes.txt", "text/plain")).toBe(true);
    expect(isMarkdownFile("sheet.csv", "text/csv")).toBe(true);
    expect(isMarkdownFile("feed.xml", "application/xml")).toBe(true);
    expect(isMarkdownFile("demo.ipynb", "")).toBe(true);
    expect(isMarkdownFile("config.ini", "text/plain")).toBe(true);
    expect(isMarkdownFile("design.svg", "image/svg+xml")).toBe(false);
  });
});

describe("prepareRenderText (D4: parsers that load on demand)", () => {
  it("prepares YAML before its view is derived; Markdown needs nothing", async () => {
    expect(prepareRenderText("notes.md")).toBeUndefined(); // nothing to load: no await on the Markdown path
    await prepareRenderText("config.yaml");
    const view = renderTextOf("config.yaml", "name: demo\nport: 8080\n");
    expect(view.data?.label).toBe("YAML");
    expect(view.text).toContain("demo");
    expect(view.text).toContain("8080");
    expect(renderTextOf("sheet.csv", "name,port\ndemo,8080\n").text).toContain("demo");
    expect(renderTextOf("config.toml", 'name = "demo"\n').text).toContain("demo");
  });

  it("drops the cut-short offer once only the YAML composer cap remains", async () => {
    await prepareRenderText("stream.yaml");
    const text = "---\na: 1\n".repeat(12_000);
    const cut = renderTextOf("stream.yaml", text);
    expect(cut.data?.readable.truncated).toBe(true);
    expect(cut.text).toContain("documents after 10,000 are not checked");
    showAllOf("stream.yaml");
    const all = renderTextOf("stream.yaml", text);
    expect(all.data?.readable.truncated).toBe(false);
    expect(all.text).toContain("Showing 10,000 of 12,000 documents.");
    expect(all.text).toContain("documents after 10,000 are not checked");
  }, 60_000);
});
