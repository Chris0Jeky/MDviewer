import { describe, expect, it, vi } from "vitest";
import { dayLabel } from "../src/desktop/shell/documents-panel";

// The panel itself is covered by tests/desktop-e2e/documents.spec.ts; the index by the Rust tests.
vi.mock("../src/desktop/native", () => ({ native: { available: false } }));
vi.mock("../src/desktop/library", () => ({ openLibraryEntry: vi.fn() }));

const at = (...parts: [number, number, number, number?, number?]) => new Date(...parts).getTime();

describe("document list day headings", () => {
  const now = at(2026, 11, 19, 9, 30);
  it("names today, yesterday and then the date", () => {
    expect(dayLabel(at(2026, 11, 19, 0, 1), now)).toBe("Today");
    expect(dayLabel(at(2026, 11, 18, 23, 59), now)).toBe("Yesterday");
    expect(dayLabel(at(2026, 11, 17, 23, 59), now)).toMatch(/17/);
    expect(dayLabel(at(2026, 11, 17), now)).not.toBe(dayLabel(at(2026, 11, 10), now));
  });
  it("shows the year only when it is not this one, and a file from the future as today", () => {
    expect(dayLabel(at(2026, 1, 3), now)).not.toContain("2026");
    expect(dayLabel(at(2025, 1, 3), now)).toContain("2025");
    expect(dayLabel(at(2026, 11, 25), now)).toBe("Today");
  });
  it("counts calendar days across a clock change", () => {
    // 23- and 25-hour days in Europe and North America; plain days elsewhere.
    for (const [month, day] of [[2, 29], [9, 25], [2, 8], [10, 1]] as const) {
      expect(dayLabel(at(2026, month, day, 12), at(2026, month, day + 1, 0, 5))).toBe("Yesterday");
      expect(dayLabel(at(2026, month, day, 0, 5), at(2026, month, day, 23, 55))).toBe("Today");
    }
  });
});
