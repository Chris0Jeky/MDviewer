import { test, expect, openFiles, readyReader } from "./helpers";
import { readRightToLeft, RIGHT_TO_LEFT, RTL_MARKDOWN } from "../helpers/rightToLeft";

test("the reader lays Arabic and Hebrew blocks out from the right", async ({ page }) => {
  const wide = `| ${["العمود الأول", ...Array.from({ length: 9 }, (_, i) => `عمود ${i + 2}`)].join(" | ")} |\n|${"---|".repeat(10)}\n| ${
    Array.from({ length: 10 }, (_, i) => `نص طويل في الخلية رقم ${i + 1}`).join(" | ")} |\n`;
  await openFiles(page, [{ name: "right-to-left.md", text: `${RTL_MARKDOWN}\n${wide}` }]);
  await readyReader(page, "دليل الرحلة");
  expect(await readRightToLeft(page, "#reader-document")).toEqual(RIGHT_TO_LEFT);

  // A table wider than the card opens on its first column, the one on the right.
  const box = page.locator("#reader-document .reader-table").last();
  const seen = await box.evaluate((wrapper) => {
    const frame = wrapper.getBoundingClientRect();
    const first = wrapper.querySelector("th")!.getBoundingClientRect();
    return { scrolls: wrapper.scrollWidth > wrapper.clientWidth + 1, first: first.left >= frame.left - 1 && first.right <= frame.right + 1 };
  });
  expect(seen).toEqual({ scrolls: true, first: true });
});
