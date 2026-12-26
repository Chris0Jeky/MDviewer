// @vitest-environment node
// Regression test for #254 item 1: a task box on a line whose list markers nest on the
// same line (`- - [ ] x`, `1. - [ ] x`, `- > - [ ] x`) is a real, writable control.
import { describe, expect, it } from "vitest";
import { applyPatches, parseActionable, planChange, sameLineBoxPrefix } from "../src/render/actionable";

function marks(text: string) {
  return parseActionable(text).controls.filter((c) => c.kind === "mark");
}

function tick(text: string, line: number): string {
  const document = parseActionable(text);
  const control = document.controls.find((c) => c.kind === "mark" && c.line === line);
  expect(control, `a mark control on line ${line}`).toBeTruthy();
  return applyPatches(text, planChange(text, document, control!, { kind: "mark", to: "x" }));
}

describe("same-line nested task boxes are controls", () => {
  it.each([
    ["- - [ ] x\n", "- - [x] x\n"],
    ["1. - [ ] x\n", "1. - [x] x\n"],
    ["- > - [ ] x\n", "- > - [x] x\n"],
    ["* 2) [ ] y\n", "* 2) [x] y\n"],
  ])("%j becomes writable", (text, after) => {
    const found = marks(text);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: "mark", line: 1, state: " " });
    expect(tick(text, 1)).toBe(after);
  });

  it("reads the state of a checked nested box", () => {
    expect(marks("1. - [x] done\n")).toMatchObject([{ kind: "mark", line: 1, state: "x" }]);
  });

  it("finds nested boxes among ordinary ones and patches only the clicked line", () => {
    const text = "- [ ] a\n- - [ ] b\n- [x] c\n";
    expect(marks(text).map((c) => c.line)).toEqual([1, 2, 3]);
    expect(tick(text, 2)).toBe("- [ ] a\n- - [x] b\n- [x] c\n");
  });
});

describe("unchanged behaviour", () => {
  it("an ordinary task box is unchanged", () => {
    expect(marks("- [ ] plain\n")).toMatchObject([{ kind: "mark", line: 1, state: " " }]);
    expect(tick("> - [ ] quoted\n", 1)).toBe("> - [x] quoted\n");
  });

  it.each([
    "- - text without a box\n",
    "- -[ ] no space after the inner marker\n",
    "- text - [ ] later on the line\n",
    "- `- [ ] in code`\n",
    "-- [ ] not a list\n",
  ])("no control for %j", (text) => {
    expect(marks(text)).toEqual([]);
  });

  it("a deep same-line prefix reaches the scanner through the parser", () => {
    // 40 nested lists stay under markdown-it's maxNesting, so the line is a paragraph and
    // the scanner runs; a run of thousands would stop parsing before any paragraph forms.
    const text = "- ".repeat(40) + "[ ] deep\n";
    expect(marks(text)).toMatchObject([{ kind: "mark", line: 1, state: " " }]);
    expect(sameLineBoxPrefix(text)).toBe(80);
  });

  it("the scanner is linear in a long marker run", () => {
    // Called directly: the parser never hands it a run this long (see above). A backtracking
    // or per-position rescan takes seconds here; one pass takes about a millisecond.
    const runs = ["- ".repeat(50000) + "x", "- ".repeat(50000) + "[ ]" + " -".repeat(50000)];
    const started = performance.now();
    expect(runs.map(sameLineBoxPrefix)).toEqual([-1, 100000]);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
