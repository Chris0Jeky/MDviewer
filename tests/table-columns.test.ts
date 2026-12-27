import { describe, expect, it } from "vitest";
import { shareWidths } from "../src/paginate/tableColumns";

const total = (widths: number[]): number => Math.round(widths.reduce((sum, width) => sum + width, 0));

describe("shareWidths", () => {
  it("leaves widths alone where every column holds its longest word", () => {
    expect(shareWidths([100, 200, 300], [60, 80, 90], [10, 10, 10], 600)).toEqual([100, 200, 300]);
  });

  it("raises a squeezed column to its longest word, at the cost of the wide one", () => {
    expect(shareWidths([30, 25, 545], [80, 50, 90], [10, 10, 10], 600)).toEqual([80, 50, 470]);
  });

  it("gives long unbroken strings an equal share where they do not fit side by side", () => {
    const widths = shareWidths([20, 280, 300], [60, 700, 700], [10, 10, 10], 600);
    expect(widths[0]).toBe(60);
    expect(widths[1]).toBeGreaterThanOrEqual(200);
    expect(widths[2]).toBeGreaterThanOrEqual(200);
    expect(total(widths)).toBe(600);
  });

  it("takes nothing that a column cannot do without", () => {
    const widths = shareWidths([40, 260, 300], [80, 260, 700], [10, 260, 10], 600);
    expect(widths[1]).toBe(260);
    expect(widths[0]).toBe(80);
    expect(total(widths)).toBe(600);
  });

  it("takes no more than half of a column, so the long cell stays readable", () => {
    const widths = shareWidths([30, 30, 30, 30, 30, 450], [110, 110, 110, 110, 110, 50], [10, 10, 10, 10, 10, 10], 600);
    expect(widths[5]).toBe(225);
    expect(widths.slice(0, 5)).toEqual([75, 75, 75, 75, 75]);
    expect(total(widths)).toBe(600);
  });
});
