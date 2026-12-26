// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { prepare, toReadable } from "../src/data";
import { parseYaml } from "../src/data/yaml";
import { parseToml } from "../src/data/toml";
import { parseCsv } from "../src/data/csv";
import type { JsonValue } from "../src/data/json";

function entries(value: JsonValue | undefined): Record<string, JsonValue> {
  expect(value?.kind).toBe("object");
  return Object.fromEntries(value?.kind === "object" ? value.entries.map(e => [e.key, e.value]) : []);
}
const fixture = (name: string): string => readFileSync(resolve("tests/fixtures/data", name), "utf8");

describe("optional YAML reader", () => {
  it("requires preparation, shares its pending load, and leaves other kinds synchronous", async () => {
    vi.resetModules();
    const data = await import("../src/data");
    expect(() => data.toReadable("a: 1", "yaml")).toThrow('await prepare("yaml")');
    const pending = data.prepare("yaml");
    expect(data.prepare("yaml")).toBe(pending);
    expect(() => data.toReadable("a: 1", "yaml")).toThrow('await prepare("yaml")');
    await pending;
    expect(data.toReadable("a: 1", "yaml").problems).toEqual([]);
    await data.prepare("csv");
    expect(data.toReadable("a\nb", "csv").problems).toEqual([]);
  });

  it("has no static yaml import or require anywhere in src/data", () => {
    for (const name of readdirSync(resolve("src/data"), { recursive: true })) {
      if (typeof name !== "string" || !name.endsWith(".ts")) continue;
      const source = readFileSync(resolve("src/data", name), "utf8");
      expect(source, name).not.toMatch(/\bfrom\s*["']yaml["']|\brequire\s*\(\s*["']yaml["']\s*\)|\bimport\s*["']yaml["']/);
    }
  });
});

describe("YAML source nodes", () => {
  beforeAll(() => prepare("yaml"));

  it("keeps scalar lexemes, decoded strings, empty nulls, and exact positions", () => {
    const result = parseYaml('hex: 0x1F\nsep: 1_000\nfloat: 1.0\nplus: +12\ninf: .inf\nyes: yes\nnone: ~\nnull: null\nempty:\nquoted: "a\\nb"\nblock: |\n  first\n  second\n');
    expect(result.problems).toEqual([]);
    const v = entries(result.values[0]);
    for (const [key, raw] of Object.entries({ hex: "0x1F", sep: "1_000", float: "1.0", plus: "+12", inf: ".inf", none: "~", null: "null", empty: "" })) {
      expect(v[key]).toMatchObject({ raw });
      expect(toReadable(`${key}: ${raw}`, "yaml").markdown.replace(/\\([!-/:-@[-`{-~])/g, "$1")).toContain(raw);
    }
    expect(v.hex).toMatchObject({ kind: "number", line: 1, column: 6 });
    expect(v.yes).toMatchObject({ kind: "string", value: "yes" });
    expect(v.quoted).toMatchObject({ kind: "string", value: "a\nb", line: 10, column: 9 });
    expect(v.block).toMatchObject({ kind: "string", value: "first\nsecond\n" });
  });

  it("keeps duplicate and complex keys in order and reports tags as warnings without losing values", () => {
    const result = parseYaml('same: 1\nsame: 2\n? [a, b]\n: !custom "<b>hi</b>"\n');
    expect(result.invalid).toBe(false);
    expect(result.problems).toEqual([expect.objectContaining({ line: 4, column: 3 })]);
    expect(result.values[0]).toMatchObject({ entries: [
      { key: "same", value: { raw: "1" } }, { key: "same", value: { raw: "2" } },
      { key: "[a, b]", value: { raw: "!custom <b>hi</b>" } },
    ] });
    const view = toReadable('v: !custom "<b>hi</b>"', "yaml");
    expect(view.markdown).toContain("\\!custom &lt;b&gt;hi&lt;\\/b&gt;".replace(/&gt;/g, "\\>"));
    expect(view.markdown).toContain("## Problems");
  });

  it("never expands aliases, including cyclic and billion-laughs input", () => {
    const source = fixture("bomb.yaml");
    const view = toReadable(source, "yaml");
    expect(view.problems).toEqual([]);
    expect(view.markdown.length).toBeLessThan(12000);
    expect(view.markdown).toContain("alias of &amp;");
    expect(parseYaml("a: &a [*a]").values[0]).toMatchObject({ entries: [{ value: { items: [{ kind: "literal", raw: "alias of &a (anchor at line 1)" }] } }] });
  });

  it("preserves root/collection tag spelling and respects explicitly tagged strings", () => {
    const result = parseYaml('%TAG !e! tag:example.test,2026:\n--- !e!record # tag comment\n{x: 1}\n');
    expect(result.invalid).toBe(false);
    expect(result.values[0]).toMatchObject({ kind: "literal", raw: "!e!record {x: 1}" });
    expect(entries(parseYaml('value: !!str 1_000').values[0]).value).toMatchObject({ kind: "string", value: "1_000" });
    expect(entries(parseYaml('value: 1__0').values[0]).value).toMatchObject({ kind: "string", value: "1__0" });
  });

  it("reports syntax errors at their exact source location and fences the source", () => {
    const source = fixture("broken.yaml");
    const view = toReadable(source, "yaml");
    expect(view.problems).toEqual([{ message: "Flow sequence in block collection must be sufficiently indented and end with a ]", line: 3, column: 1 }]);
    expect(view.markdown).toContain("```\n" + source + "\n```");
  });

  it("uses document and value budgets and the existing conversation lens", () => {
    const view = toReadable(fixture("multi.yaml"), "yaml", { maxRecords: 2 });
    expect(view.markdown).toContain("3 documents");
    expect(view.markdown).toContain("## Document 2");
    expect(view.markdown).toContain("Showing 2 of 3 documents.");
    expect(view.truncated).toBe(true);
    expect(toReadable("a: 1\nb: 2", "yaml", { maxValues: 2 }).markdown).toContain("Showing 2 of 3 values.");
    const conversation = toReadable("- role: user\n  content: Hello\n- role: assistant\n  content: Welcome\n", "yaml");
    expect(conversation.markdown).toContain("## User");
    expect(conversation.markdown).toContain("> Welcome");
  });

  it("uses the D6 generic layout inside unchanged YAML multi-document framing", () => {
    const result = toReadable('---\nnested: {x: 1}\nafter: "true"\nrun: "one\\ntwo"\n---\nlast: done', "yaml");
    expect(result.markdown).toContain("YAML · 63 B · 2 documents");
    expect(result.markdown).toContain("## Document 1 (line 2)");
    expect(result.markdown).toContain("| nested | x: 1 |\n| after | \\\"true\\\" |");
    expect(result.markdown).toContain("### run\n\n```\none\ntwo\n```");
    expect(result.markdown).toContain("## Document 2 (line 6)");
  });
});

describe("TOML 1.0", () => {
  it("reads the complete invented config and preserves every scalar family", () => {
    const source = fixture("app.toml");
    const result = parseToml(source);
    expect(result.problem).toBeUndefined();
    const v = entries(result.value);
    for (const [key, raw] of Object.entries({ decimal: "1_000", hex: "0x1F", octal: "0o755", binary: "0b1010", signed: "+12", negative: "-42", float: "1.0", exponent: "-1_2.5_0e+2", infinite: "inf", nan: "-nan", offset: "1979-05-27T07:32:00-07:00", local: "1979-05-27 07:32:00.123", date: "1979-05-27", time: "07:32:00" })) {
      expect(v[key], key).toMatchObject({ raw });
      expect(toReadable(`${key} = ${raw}`, "toml").markdown.replace(/\\([!-/:-@[-`{-~])/g, "$1")).toContain(raw);
    }
    expect(v.basic).toMatchObject({ kind: "string", value: "hello\tworld" });
    expect(v.literal).toMatchObject({ kind: "string", value: "C:\\invented\\path" });
    expect(v.multibasic).toMatchObject({ kind: "string", value: "one two\nthree\n" });
    expect(v.multiliteral).toMatchObject({ kind: "string", value: "one\n\\two\n" });
    expect(v.products).toMatchObject({ kind: "array", items: [
      { entries: [{ key: "name", value: { value: "Pencil" } }, { key: "price", value: { raw: "1.25" } }] },
      { entries: [{ key: "name", value: { value: "Paper" } }, { key: "price", value: { raw: "2.0" } }] },
    ] });
  });

  it("retains table/dotted-key order, quoted keys, and source positions", () => {
    const result = parseToml('first = 1\r\n"odd.key".leaf = "ok"\r\n[a.b]\r\nx = [1, # comment\r\n2,]\r\n[a]\r\ny = { z = true }\r\n');
    expect(result.problem).toBeUndefined();
    expect(result.value).toMatchObject({ entries: [
      { key: "first", value: { raw: "1", line: 1, column: 9 } },
      { key: "odd.key", value: { entries: [{ key: "leaf", value: { value: "ok", line: 2, column: 18 } }] } },
      { key: "a", value: { entries: [{ key: "b" }, { key: "y" }] } },
    ] });
  });

  it("reports a duplicate at its exact line and column then fences the source", () => {
    const source = fixture("broken.toml");
    const view = toReadable(source, "toml");
    expect(view.problems).toEqual([{ message: "Duplicate key 'port'", line: 3, column: 1 }]);
    expect(view.markdown).toContain("```\n" + source + "\n```");
  });

  it.each([
    '[a]\nx=1\n[a]', 'a.b=1\n[a]', 'a={b=1}\na.c=2', 'a={b={}}\n[a.b]', 'a=[]\n[[a]]', 'a=1\na.b=2',
    '[a.b]\nx=1\n[a]\nb.c=2', '[a.b.c]\nx=1\n[a]\nb.y=2\n[a.b]\nz=3',
    'a="\\q"', 'a="\\uD800"', 'a="\\U00110000"', 'a="unterminated', "a='unterminated", 'a="raw\nnewline"',
    'a=01', 'a=1__0', 'a=0x_1', 'a=+0x1', 'a=1.', 'a=.1', 'a=1e', 'a=1e_2', 'a=NaN', 'a=TRUE',
    'a=1979-02-30', 'a=24:00:00', 'a=1979-05-27T07:32:00+24:00', 'a={x=1,}', 'a={\nx=1}', 'a=[1 2]', 'a=1 garbage',
  ])("rejects malformed input without throwing: %s", source => {
    const view = toReadable(source, "toml");
    expect(view.problems.length).toBeGreaterThan(0);
    expect(view.markdown).toContain("invalid document");
    expect(view.problems[0]!.line).toBeGreaterThan(0);
    expect(view.problems[0]!.column).toBeGreaterThan(0);
  });

  it.each([
    'a=+inf\nb=-inf\nc=+nan\nd=nan', 'a=0\nb=-0\nc=0.0\nd=1e+03',
    'a="""\nline \\\n \t  continued"""', "a='''\nline\nsecond'''", 'a="""ends with two quotes"""""',
    String.raw`a="\b\t\n\f\r\"\\\u0041\U0001F600"`, 'a=2000-02-29t12:00:00z',
    '[[fruits]]\nname="apple"\n[fruits.physical]\ncolor="red"\n[[fruits.varieties]]\nname="red"\n[[fruits]]\nname="banana"',
  ])("accepts valid TOML: %s", source => expect(parseToml(source).problem).toBeUndefined());

  it("uses the conversation lens without format-specific recognition", () => {
    const view = toReadable('[[messages]]\nrole="user"\ncontent="Hello"\n[[messages]]\nrole="assistant"\ncontent="Welcome"', "toml");
    expect(view.markdown).toContain("## User");
    expect(view.markdown).toContain("> Welcome");
  });

  it("bounds combined dotted-key, table and value depth before rendering", () => {
    const source = `[${Array.from({ length: 300 }, (_, i) => `k${i}`).join('.')} ]\nvalue=${'['.repeat(300)}0${']'.repeat(300)}`;
    const view = toReadable(source, "toml");
    expect(view.problems[0]?.message).toContain("maximum depth of 512");
    expect(view.problems[0]?.line).toBe(2);
  });
});

describe("CSV and TSV fields", () => {
  it("G6 keeps CSV text and empty cells unquoted; G3a aligns only JSON-grammar numeric columns", () => {
    const view = toReadable('n,mixed,leading,empty,bool\n1,2,01,,true\n-2.5e+3,text,02,,false', "csv");
    expect(view.markdown).toContain("| ---: | --- | --- | --- | --- |");
    expect(view.markdown).toContain("| 1 | 2 | 01 |  | true |");
    expect(view.markdown).not.toContain("empty string");
    expect(view.markdown).not.toContain("## 0");
    expect(toReadable("n\tempty\n1\t\n", "csv", { fileName: "values.tsv" }).markdown).toContain("| 1 |  |");
  });

  it("G6 quotes typed-looking YAML and TOML strings without coercing the parser nodes", async () => {
    await prepare("yaml");
    for (const [kind, source] of [["yaml", 'port: "1"\nflag: "true"\nword: " padded "'], ["toml", 'port="1"\nflag="true"\nword=" padded "']] as const) {
      const md = toReadable(source, kind).markdown;
      expect(md).toContain('| port | \\"1\\" |');
      expect(md).toContain('| flag | \\"true\\" |');
      expect(md).toContain('| word | \\"&#32;padded&#32;\\" |');
    }
  });

  it("decodes RFC quotes and keeps ragged records, headers and strings", () => {
    const parsed = parseCsv(fixture("people.csv"));
    expect(parsed.problems).toEqual([]);
    expect(parsed.columns).toBe(5);
    expect(parsed.value.items[0]).toMatchObject({ entries: [
      { key: "name", value: { value: "Ada, A.", line: 2, column: 1 } },
      { key: "note", value: { value: 'Says "hello"' } },
      { key: "column 3", value: { value: "001" } },
      { key: "name (2)", value: { value: "Al" } },
    ] });
    expect(parsed.value.items[1]).toMatchObject({ entries: [
      { value: { value: "Bo" } }, { value: { value: "first\nsecond" } },
      { value: { value: "2024-01-02" } }, { value: { value: "B" } }, { key: "column 5", value: { value: "extra" } },
    ] });
    // Records stay ragged (one row reaches every column), so nothing is padded.
    expect(parsed.value.items[2]?.kind === "object" && parsed.value.items[2].entries).toHaveLength(1);
    // A header column no row reaches is named once, as a blank cell on the first record.
    const padded = parseCsv("a,b,c\n1\n2,3\n").value.items[0];
    expect(padded).toMatchObject({ entries: [{ key: "a" }, { key: "c", value: { kind: "literal", raw: "" } }] });
    const second = parseCsv("a,b,c\n1\n2,3\n").value.items[1];
    expect(second?.kind === "object" ? second.entries : []).toHaveLength(2);
  });

  it.each(["\r\n", "\n", "\r"])("accepts %j row ends and no phantom row after a final terminator", ending => {
    expect(parseCsv(`a,b${ending}x,y${ending}`).value.items).toHaveLength(1);
    expect(parseCsv(`a${ending}x${ending}${ending}`).value.items).toHaveLength(2);
    expect(parseCsv(`a,b${ending}x,`).value.items[0]).toMatchObject({ entries: [{ value: { value: "x" } }, { value: { value: "" } }] });
  });

  it("disambiguates colliding generated and literal headers without dropping cells", () => {
    const row = parseCsv('x,x,x (2),,column 4\na,b,c,d,e,extra').value.items[0];
    expect(row?.kind === "object" && row.entries.map(e => e.key)).toEqual(["x", "x (2)", "x (2) (2)", "column 4", "column 4 (2)", "column 6"]);
  });

  it("reports the opening quote position and still displays the rest", () => {
    const view = toReadable('name,note\r\nA,"open\r\nrest', "csv");
    expect(view.problems).toEqual([{ message: "Unterminated quoted field", line: 2, column: 3 }]);
    expect(view.markdown).toContain("open<br>rest");
  });

  it("uses values, not maxRecords, to bound rows and keeps the whole overview", () => {
    const view = toReadable('a,b\n1,2\n3,4\n5,6', "csv", { maxValues: 7, maxRecords: 1 });
    expect(view.markdown).toContain("CSV · 15 B · 3 rows, 2 columns");
    expect(view.markdown).toContain("| 3 | 4 |");
    expect(view.markdown).not.toContain("| 5 | 6 |");
    expect(view.markdown).toContain("Showing 2 of 3 rows.");
    expect(view.truncated).toBe(true);
    const large = toReadable('a\n' + Array.from({ length: 600 }, (_, i) => String(i)).join('\n'), "csv", { maxRecords: 1 });
    expect(large.truncated).toBe(false);
    expect(large.markdown).toContain("| 599 |");
    expect(toReadable('a\nx', "csv", { maxValues: 0 }).markdown).toContain("Showing 0 of 1 rows.");
  });

  it("selects tab only from a TSV filename", () => {
    const view = toReadable('name\tvalue\r\nA\t001\r\n', "csv", { fileName: "METRICS.TSV" });
    expect(view.problems).toEqual([]);
    expect(view.markdown).toContain("TSV ·");
    expect(view.markdown).toContain("1 row, 2 columns");
    expect(view.markdown).toContain("| A | 001 |");
    expect(parseCsv('a\tb\nx\ty').columns).toBe(1);
  });
});

describe("hostile sizes (review of #281)", () => {
  it("parses a very wide TOML table in linear time", () => {
    const text = Array.from({ length: 150_000 }, (_, i) => `k${i} = ${i}`).join("\n");
    const started = performance.now();
    const view = toReadable(text, "toml", { maxValues: 10 });
    expect(view.problems).toEqual([]);
    // Quadratic key checks took minutes here; linear is well under a second.
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 60_000);

  it("lists at most 100 problems and counts one stray quote per field", () => {
    const view = toReadable("a\n" + '5"x"\n'.repeat(5_000), "csv");
    expect(view.problems).toHaveLength(5_000);
    expect(view.markdown.match(/^- Line /gm)?.length).toBe(100);
    expect(view.markdown).toContain("- And 4,900 more problems.");
  });

  it("names many duplicate headers without a quadratic search", () => {
    const view = toReadable(Array.from({ length: 50_000 }, () => "x").join(",") + "\n", "csv", { maxValues: 5 });
    expect(view.markdown).toContain("50,000 columns");
    expect(view.markdown).toContain("x \\(50000\\)");
  }, 60_000);

  it("names the columns of a header-only CSV", () => {
    expect(toReadable("name,age\n", "csv").markdown).toContain("Columns: name, age");
  });
});

describe("Codex on #281", () => {
  it("lets dotted keys extend a supertable a header created implicitly, and closes it after", () => {
    expect(toReadable("[a.b.c]\nx = 1\n[a]\nb.y = 2\n", "toml").problems).toEqual([]);
    expect(toReadable("[a.b.c]\nx = 1\n[a]\nb.y = 2\n[a.b]\nz = 3\n", "toml").problems[0]?.message).toContain("Redefined table");
    expect(toReadable("[a.b]\nx = 1\n[a]\nb.y = 2\n", "toml").problems[0]?.message).toContain("Redefined table");
  });

  it("keeps a header column that no row fills", () => {
    const md = toReadable("a,b\n1\n", "csv").markdown;
    expect(md).toMatch(/^\| a \| b \|$/m);
  });
});

describe("ragged CSV stays linear (verification of #281)", () => {
  it("does not pad every row to the widest row", () => {
    const text = "a\n" + "1\n".repeat(200_000) + ",".repeat(5_000) + "\n";
    const started = performance.now();
    const view = toReadable(text, "csv", { maxValues: 50 });
    expect(view.markdown).toContain("5,001 columns");
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 60_000);
});

describe("memory before the display budget, and YAML/CSV fidelity (#282)", () => {
  beforeAll(() => prepare("yaml"));
  const NL = String.fromCharCode(10);

  it("composes at most 10,000 YAML documents and counts the rest", () => {
    const text = "---" + NL + "a: 1" + NL;
    const result = parseYaml(text.repeat(12_000));
    expect(result.values).toHaveLength(10_000);
    expect(result.unread).toBe(2_000);
    expect(parseYaml(text.repeat(10_000))).toMatchObject({ unread: 0 });
    expect(parseYaml(text.repeat(10_001))).toMatchObject({ unread: 1 });
    const view = toReadable(text.repeat(12_000), "yaml");
    expect(view.markdown).toContain("12,000 documents");
    expect(view.markdown).toContain("documents after 10,000 are not checked");
    expect(view.markdown).toContain("Showing 500 of 12,000 documents.");
    expect(view.truncated).toBe(true);
    // Once every composed document is shown, only the unread cap remains: not a cut-short view.
    const complete = toReadable(text.repeat(12_000), "yaml", { maxRecords: 20_000 });
    expect(complete.markdown).toContain("Showing 10,000 of 12,000 documents.");
    expect(complete.markdown).toContain("documents after 10,000 are not checked");
    expect(complete.truncated).toBe(false);
    // A stream within the cap carries no not-checked note.
    const within = toReadable(text.repeat(10_000), "yaml", { maxRecords: 20_000 });
    expect(within.markdown).not.toContain("are not checked");
    expect(within.truncated).toBe(false);
  }, 60_000);

  it("counts a stream of bare document markers in bounded time", () => {
    const started = performance.now();
    const result = parseYaml("---" + NL + "a: 1" + NL + ("---" + NL).repeat(200_001));
    expect(result.values.length + result.unread).toBe(200_002);
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 60_000);

  it("reads stream-level errors and warnings that belong to no document", () => {
    const bad = toReadable("%YAML abc" + NL, "yaml");
    expect(bad.markdown).toContain("invalid document");
    expect(bad.problems).toEqual([{ message: "Unsupported YAML version abc", line: 1, column: 7 }]);
    const warn = toReadable("%FOO bar" + NL, "yaml");
    expect(warn.problems[0]?.message).toBe("Unknown directive %FOO");
    expect(warn.markdown).toContain("## Problems");
  });

  it("flags an alias with no anchor before it and names where a real anchor is", () => {
    const missing = toReadable("a: 1" + NL + "b: *nope" + NL, "yaml");
    expect(missing.problems).toEqual([{ message: "Alias *nope has no anchor before it", line: 2, column: 4 }]);
    expect(missing.markdown).toContain("alias of &amp;nope");
    const good = toReadable("a: &x 1" + NL + "b: *x" + NL, "yaml");
    expect(good.problems).toEqual([]);
    expect(good.markdown).toContain("anchor at line 1");
    expect(toReadable("a: &a [*a]", "yaml").problems).toEqual([]);
    // A second document starts with no anchors of the first.
    expect(toReadable("a: &x 1" + NL + "---" + NL + "b: *x" + NL, "yaml").problems).toHaveLength(1);
  });

  it.each([",", "\t"])("checks every skipped field with %j, including quotes across CRLF", delimiter => {
    const text = [
      ["first", "second"].join(delimiter),
      ['"a""b"tail', '"row\r\none"'].join(delimiter),
      ['"hidden""value"', 'x"bad', ""].join(delimiter),
      '"never closed',
    ].join("\r\n");
    const full = parseCsv(text, delimiter);
    const capped = parseCsv(text, delimiter, 1);
    expect(capped.rows).toBe(3);
    expect(capped.keys).toEqual(["first", "second", "column 3"]);
    expect(capped.value.items).toEqual(full.value.items.slice(0, 1));
    expect(capped.value.items[0]).toMatchObject({ entries: [
      { value: { value: 'a"btail', line: 2, column: 1 } },
      { value: { value: "row\r\none", line: 2, column: 12 } },
    ] });
    expect(capped.problems).toEqual([
      { line: 2, column: 7, message: "Unexpected text after a quoted field" },
      { line: 4, column: 18, message: "Quote in an unquoted field" },
      { line: 5, column: 1, message: "Unterminated quoted field" },
    ]);
    expect(parseCsv(text, delimiter, 0).problems).toEqual(capped.problems);
  });

  it("retains CSV rows only up to the cap yet counts every row, column and problem", () => {
    const text = "a,b" + NL + "1,2" + NL + "3,4" + NL + "5,6,7" + NL + '8,"9' + NL;
    const full = parseCsv(text);
    const capped = parseCsv(text, ",", 2);
    expect(capped.value.items).toHaveLength(2);
    expect(capped.rows).toBe(full.rows);
    expect(capped.rows).toBe(4);
    expect(capped.columns).toBe(3);
    expect(capped.keys).toEqual(full.keys);
    expect(capped.problems).toEqual(full.problems);
    const view = toReadable(text, "csv", { maxValues: 4 });
    expect(view.markdown).toContain("4 rows, 3 columns");
    expect(view.markdown).toContain("Showing 1 of 4 rows.");
    expect(toReadable("a,b" + NL + "1,2" + NL, "csv", { maxValues: 0 }).markdown).not.toContain("Columns:");
  });
});

describe("columns are UTF-16 code units in every parser (#282)", () => {
  beforeAll(() => prepare("yaml"));
  const NL = String.fromCharCode(10);
  // An emoji is two code units, so an error after it sits where it would after two ASCII letters.
  it("counts an emoji as two columns in JSON, TOML, CSV and YAML", () => {
    const column = (template: string, kind: "json" | "toml" | "csv" | "yaml", fill: string): number | undefined =>
      toReadable(template.replace("@", fill) + NL, kind).problems[0]?.column;
    for (const [template, kind] of [['["@" x]', "json"], ['a = "@" x', "toml"], ['"@"x,1', "csv"], ['a: "@" x', "yaml"]] as const) {
      const ascii = column(template, kind, "ab");
      expect(ascii, kind).toBeDefined();
      expect(column(template, kind, "\u{1F600}"), kind).toBe(ascii);
    }
  });
});

describe("comments the view leaves out are counted", () => {
  const overview = (text: string, kind: "yaml" | "toml" | "json"): string => toReadable(text, kind).markdown.split("\n")[1]!;

  it("counts YAML comments, not a # inside a scalar, a string or a script", async () => {
    await prepare("yaml");
    const text = "# top\n# two\na: 1 # why\nb: x#y\nc: 'it # is'\nd: \"# no\"\nurl: http://a.test/#top\nrun: |\n  # a script's own comment\n  npm ci\nfold: >\n  # text\n#---\ne: [1, # in\n  2]\n---\n# next\nf: 1\n";
    expect(overview(text, "yaml")).toMatch(/ · 2 documents · 6 comments not shown \(see Edit\)$/);
    expect(overview("a: 1 # why\n", "yaml")).toMatch(/ · object with 1 key · 1 comment not shown \(see Edit\)$/);
    expect(overview("a: '#'\n", "yaml")).toMatch(/object with 1 key$/);
  });

  it("counts TOML comments, not a # inside a string", () => {
    expect(overview("# top\na = 1 # why\nb = \"# no\"\nc = '#'\nd = \"\"\"\n# no\n\"\"\"\n[t] # table\ne = [ # list\n  1, # one\n]\n", "toml")).toMatch(/ · 5 comments not shown \(see Edit\)$/);
    expect(overview("a = '#'\n", "toml")).toMatch(/object with 1 key$/);
  });

  it("counts comments in JSON, line and block, not // in a string", () => {
    expect(overview('// top\n{"a": "http://x", /* b\n // c */ "d": "/* no */"} // end', "json")).toMatch(/ · object with 2 keys · 3 comments not shown \(see Edit\)$/);
    expect(overview('{"a": "//", }', "json")).toMatch(/object with 1 key$/);
  });

  it("leaves an invalid file alone: its raw text shows the comments", async () => {
    await prepare("yaml");
    expect(overview("# c\na: [1\n", "yaml")).toMatch(/invalid document$/);
    expect(overview("# c\na = \n", "toml")).toMatch(/invalid document$/);
  });
});
