// @vitest-environment node
import { describe, expect, it } from "vitest";
import { liveDelay } from "../src/desktop/reader/pace";

describe("live redraw pace", () => {
  it("waits as long as the last redraw took, between 120 ms and 2 s", () => {
    expect([0, 40, 120, 350, 2_000, 5_000].map(liveDelay)).toEqual([120, 120, 120, 350, 2_000, 2_000]);
  });
});
