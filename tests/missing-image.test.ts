import { expect, it } from "vitest";
import { imageName } from "../src/render/missingImage";

it("names an image for a notice without its encoding, and a long one shortly", () => {
  expect(imageName("img/my%20chart.png")).toBe("img/my chart.png");
  expect(imageName(`img/a.png?${"x".repeat(2_000)}`)).toBe("a.png");
  expect(imageName("100%.png")).toBe("100%.png");
});
