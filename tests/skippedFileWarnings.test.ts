import { describe, expect, it } from "vitest";
import { skippedFileWarnings } from "../src/app/App";

describe("skippedFileWarnings", () => {
  it("keeps a type rejection and a size refusal from one drop side by side", () => {
    const warnings = skippedFileWarnings(["image.png"], ["huge.md"]);
    expect(warnings.map((w) => w.message)).toEqual([
      "Skipped “image.png”: MDviewer cannot edit this type of file. Open Markdown, plain text, JSON, CSV, HTML or source code instead.",
      "Skipped “huge.md” — over the 25 MB limit.",
    ]);
  });

  it("counts several oversized files instead of quoting them as one name", () => {
    expect(skippedFileWarnings([], ["a.md", "b.md"]).map((w) => w.message)).toEqual([
      "Skipped 2 files (a.md, b.md) — over the 25 MB limit.",
    ]);
  });

  it("keeps the plural type-rejection wording", () => {
    expect(skippedFileWarnings(["a.png", "b.mp3"], []).map((w) => w.message)).toEqual([
      "Skipped 2 files (a.png, b.mp3): MDviewer cannot edit this type of file. Open Markdown, plain text, JSON, CSV, HTML or source code instead.",
    ]);
  });

  it("returns nothing for an empty batch", () => {
    expect(skippedFileWarnings([], [])).toEqual([]);
  });

  it("keeps all three refusal categories distinct in the same batch", () => {
    const messages = skippedFileWarnings(["image.png"], ["huge.md"], ["broken.md"]).map((w) => w.message);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toContain("cannot edit this type");
    expect(messages[1]).toContain("25 MB");
    expect(messages[2]).toContain("could not be read");
    expect(messages[2]).toContain("broken.md");
  });

  it("says why a file in another encoding is refused, and what to do", () => {
    expect(skippedFileWarnings([], [], ["broken.md"], ["sales.csv"]).map((w) => w.message)).toEqual([
      "Skipped \"broken.md\" — could not be read. Try opening the file again.",
      "Skipped “sales.csv”: damaged, or not UTF-8 or UTF-16 text. Save as UTF-8 in the program that made it (in Excel, “CSV UTF-8”), then open it again.",
    ]);
    expect(skippedFileWarnings([], [], [], ["a.csv", "b.txt"])[0]?.message).toContain("Skipped 2 files (a.csv, b.txt): damaged, or not UTF-8");
  });

  it("counts several unreadable files separately from unsupported types", () => {
    const warnings = skippedFileWarnings([], [], ["one.md", "two.markdown"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toBe("Skipped 2 files (one.md, two.markdown) — could not be read. Try opening the file again.");
    expect(warnings[0]?.message).not.toContain("cannot edit this type");
  });
});
