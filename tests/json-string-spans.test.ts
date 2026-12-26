import { describe, expect, it } from "vitest";
import { parseJson } from "../src/data/json";
import { toReadable } from "../src/data";

describe("JSON string spans", () => {
  const prefix = "ab🌙é".repeat(512);
  it("retains arbitrary raw runs, adjacent escapes, and empty spans", () => {
    const values = ["", prefix, prefix + '"\\\r\n/\u0000' + prefix, "\ud800", "\udfff", "\u2028\u2029"];
    for (const value of values) {
      const source = JSON.stringify(value);
      expect(parseJson(source).value).toEqual({ kind: "string", value, line: 1, column: 1 });
      expect(parseJson('{"' + prefix + '":' + source + '}').value).toMatchObject({
        entries: [{ key: prefix, value: { value, column: prefix.length + 5 } }],
      });
    }
  });

  it("reports the original UTF-16 column for every literal control and after escapes", () => {
    const raw = '"' + prefix + String.raw`\\n\u263a` + prefix;
    for (let c = 0; c < 32; c++) {
      expect(parseJson(raw + String.fromCharCode(c) + '"', false, 6).problem)
        .toEqual({ message: "Unescaped control character in a string", line: 7, column: raw.length + 1 });
    }
    expect(parseJson(raw).problem).toEqual({ message: "Unterminated string", line: 1, column: raw.length + 1 });
    expect(parseJson(raw + "\\").problem).toEqual({ message: "Invalid string escape", line: 1, column: raw.length + 2 });
    expect(parseJson(raw + "\\u12!").problem)
      .toEqual({ message: "Expected four hexadecimal digits after '\\u'", line: 1, column: raw.length + 5 });
  });

  it("keeps JSONL tail errors discoverable after a valid display-budgeted record", () => {
    const result = toReadable('"' + prefix + '"\r\n\r\n"' + prefix + '\t"', "jsonl", { maxRecords: 1 });
    expect(result.problems).toEqual([{ message: "Unescaped control character in a string", line: 3, column: prefix.length + 2 }]);
    expect(result.truncated).toBe(true);
    expect(result.markdown).toContain(prefix);
  });
});
