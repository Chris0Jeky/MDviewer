// @vitest-environment node
import { describe, expect, it } from "vitest";
import { findMatches, MAX_SEARCH_MATCHES, nextMatch, offsetAfterReplacement, replaceMatches, replacementByteLength, selectedMatchIndex } from "../src/ui/EditorSearchModel";

describe("source search: literal matching", () => {
  it("finds punctuation literally, without interpreting a regular expression", () => {
    expect(findMatches("a.*[x] aZZx a.*[x]", "a.*[x]").matches).toEqual([
      { start: 0, end: 6 }, { start: 12, end: 18 },
    ]);
  });

  it("supports case matching without changing native UTF-16 offsets", () => {
    expect(findMatches("İ😀 Foo foo FOO", "foo").matches).toEqual([
      { start: 4, end: 7 }, { start: 8, end: 11 }, { start: 12, end: 15 },
    ]);
    expect(findMatches("İ😀 Foo foo FOO", "foo", true).matches).toEqual([{ start: 8, end: 11 }]);
  });

  it("uses non-overlapping matches and never creates empty-query matches", () => {
    expect(findMatches("aaaaa", "aa").matches).toEqual([{ start: 0, end: 2 }, { start: 2, end: 4 }]);
    expect(findMatches("hello", "")).toEqual({ matches: [], limited: false });
  });

  it("rejects oversized regex compilation before it can strand search", () => {
    expect(() => findMatches("small", "a".repeat(100_000))).toThrow("maximum 2,000 characters");
  });

  it("bounds stored ranges and distinguishes exactly-at-limit from truncation", () => {
    const exact = findMatches("a".repeat(MAX_SEARCH_MATCHES), "a");
    expect(exact.matches).toHaveLength(MAX_SEARCH_MATCHES);
    expect(exact.limited).toBe(false);
    const truncated = findMatches("a".repeat(MAX_SEARCH_MATCHES + 1), "a");
    expect(truncated.matches).toHaveLength(MAX_SEARCH_MATCHES);
    expect(truncated.limited).toBe(true);
    expect(truncated.matches.at(-1)).toEqual({ start: MAX_SEARCH_MATCHES - 1, end: MAX_SEARCH_MATCHES });
  });
});

describe("source search: navigation", () => {
  const matches = [{ start: 2, end: 4 }, { start: 8, end: 10 }, { start: 14, end: 16 }];

  it("uses the caret or selection, then wraps in either direction", () => {
    expect(nextMatch(matches, { start: 0, end: 0 }, 1)).toBe(0);
    expect(nextMatch(matches, { start: 5, end: 5 }, 1)).toBe(1);
    expect(nextMatch(matches, { start: 5, end: 5 }, -1)).toBe(0);
    expect(nextMatch(matches, matches[2]!, 1)).toBe(0);
    expect(nextMatch(matches, matches[0]!, -1)).toBe(2);
  });

  it("handles missing results without inventing an index", () => {
    expect(nextMatch([], { start: 0, end: 0 }, 1)).toBe(-1);
  });
});

describe("source search: replacement construction", () => {
  it("moves an offset with the text around it", () => {
    // "xx-xx-" becomes "abc-abc-"
    const matches = [{ start: 0, end: 2 }, { start: 3, end: 5 }];
    expect([0, 1, 2, 3, 5, 6].map((offset) => offsetAfterReplacement(matches, "abc", offset))).toEqual([0, 3, 3, 4, 7, 8]);
  });

  it("preflights multiplied UTF-8 size without constructing the replacement result", () => {
    const source = "x".repeat(10_000);
    expect(replacementByteLength(source, findMatches(source, "x").matches, "é".repeat(10_000)))
      .toBe(200_000_000);
    expect(replacementByteLength("Kk", findMatches("Kk", "k").matches, "😀")).toBe(8);
  });

  it("counts surrogate pairs formed at a replacement boundary exactly", () => {
    expect(replacementByteLength("x\udc00", [{ start: 0, end: 1 }], "\ud800")).toBe(4);
    expect(replacementByteLength("\ud800x", [{ start: 1, end: 2 }], "\udc00")).toBe(4);
  });
  it("treats replacement dollars and markup as ordinary source text", () => {
    const source = "cat and cat";
    expect(replaceMatches(source, findMatches(source, "cat").matches, "$&<b>"))
      .toBe("$&<b> and $&<b>");
  });

  it("supports deletion and preserves unmatched Unicode source exactly", () => {
    const source = "😀aİ a尾";
    expect(replaceMatches(source, findMatches(source, "a").matches, "")).toBe("😀İ 尾");
    expect(replaceMatches(source, [], "unused")).toBe(source);
  });
});

describe("large ordered match lists", () => {
  it("agrees with linear selection rules across exact, partial, adjacent and empty selections", () => {
    const matches = findMatches("aAa xaaa 🦊 Aa", "a").matches;
    for (let start = 0; start <= 17; start++) {
      for (let end = start; end <= 17; end++) {
        const selection = { start, end };
        const current = matches.findIndex(m => m.start === start && m.end === end);
        const forward = matches.findIndex(m => m.start >= end);
        let backward = matches.length - 1;
        while (backward >= 0 && matches[backward]!.end > start) backward--;
        expect(selectedMatchIndex(matches, selection)).toBe(current);
        expect(nextMatch(matches, selection, 1)).toBe(current >= 0 ? (current + 1) % matches.length : forward < 0 ? 0 : forward);
        expect(nextMatch(matches, selection, -1)).toBe(current >= 0 ? (current + matches.length - 1) % matches.length : backward < 0 ? matches.length - 1 : backward);
      }
    }
  });

  it("reads logarithmically many ranges near the search limit", () => {
    const ranges = findMatches("x ".repeat(MAX_SEARCH_MATCHES), "x").matches;
    let reads = 0;
    const matches = new Proxy(ranges, { get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    } });
    const last = ranges[ranges.length - 1]!;
    expect(selectedMatchIndex(matches, last)).toBe(ranges.length - 1);
    expect(nextMatch(matches, last, 1)).toBe(0);
    expect(nextMatch(matches, last, -1)).toBe(ranges.length - 2);
    expect(reads).toBeLessThanOrEqual(46);
  });
});
