import { describe, expect, it } from "vitest";
import { toReadable } from "../src/data";
import { linePrefix } from "../src/data/lines";

// Differential oracle: keep the previous split semantics, including the deliberately different
// empty-file summaries for plain text vs. source code. Exhaustively place CR/LF around payload.
describe("budgeted line previews", () => {
  it("matches split-and-join across mixed endings, empty lines, and every cut", () => {
    const inputs = [""];
    for (let n = 0, start = 0; n < 4; n++) {
      const end = inputs.length;
      for (let i = start; i < end; i++) for (const c of ["x", "\r", "\n"]) inputs.push(inputs[i]! + c);
      start = end;
    }
    for (const source of inputs) for (const emptyLines of [0, 1] as const) {
      const lines = source === "" && !emptyLines ? [] : source.split(/\r\n|\r|\n/);
      if (lines.length > 1 && lines.at(-1) === "") lines.pop();
      for (let max = 0; max <= lines.length + 1; max++) {
        const result = linePrefix(source, max, emptyLines);
        expect(result).toEqual({ total: lines.length, shown: Math.min(lines.length, max),
          text: lines.slice(0, max).join("\n") });
      }
    }
  });

  it("reports UTF-8 size on either side of the ASCII path, including replacement encoding", () => {
    for (const source of ["A\x00\x7f", "é", "\u0080\u07ff\u0800", "雪", "🥁", "\ud800x\udc00"]) {
      expect(toReadable(source, "text").markdown).toContain(` · ${new TextEncoder().encode(source).length} B · `);
    }
  });

  it("keeps the distinct empty-file and source-map contracts on the shared literal layout", () => {
    for (const kind of ["text", "code"] as const) {
      const empty = toReadable("", kind);
      expect(empty.markdown).toContain(kind === "text" ? "Plain text · 0 B · 1 line" : "Source code · 0 B · 0 lines");
      const result = toReadable("sample\r\nlast", kind, { fileName: "sample.py", maxLines: 1 });
      expect(result.markdown).toContain(kind === "text" ? "\n```\nsample\n```" : "\n```python\nsample\n```");
      expect([...result.map]).toEqual(kind === "text"
        ? [[1, "$"], [4, "line 1"], [5, "line 1"], [6, "line 1"]]
        : [[1, "$"]]);
    }
  });

  for (const [kind, fileName] of [["text", "events.log"], ["code", "events.py"]] as const) {
    it(`shows only the literal prefix and still counts the omitted tail for ${kind}`, () => {
      const source = "α  \r\n\n```\r" + "unshown\n".repeat(999) + "last";
      const result = toReadable(source, kind, { fileName, maxLines: 3 });
      expect(result.markdown).toContain("1,003 lines");
      expect(result.markdown).toContain("\nα  \n\n```\n````");
      expect(result.markdown).toContain("Showing 3 of 1,003 lines.");
      expect(result.markdown).not.toContain("unshown");
      expect(result.truncated).toBe(true);
      expect(result.problems).toEqual([]);
    });
  }
});
