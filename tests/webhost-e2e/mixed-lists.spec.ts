import { test, expect, readyReader, writeFile } from "../desktop-e2e/helpers";

// Firefox and Safari align a list item as its list is read: an Arabic item below an English one started at the left,
// at the far end from its bullet.
test("an item that reads the other way than its list starts at its own side", async ({ page, browserName }) => {
  const name = "mixed.md";
  const buffer = Buffer.from("# Lists\n\n- outer\n  - داخلي\n\n1. ثالث\n   - inner\n");
  if (browserName === "chromium") {
    await writeFile(page, name, buffer);
    await page.evaluate(name => { window.__pick = [name]; }, name);
    await page.keyboard.press("Control+o");
  } else {
    const choose = page.waitForEvent("filechooser");
    await page.keyboard.press("Control+o");
    await (await choose).setFiles({ name, mimeType: "text/markdown", buffer });
  }
  await readyReader(page, "Lists");
  const sides = await page.locator("#reader-document li").evaluateAll(items => items.map(item => {
    const range = document.createRange();
    range.selectNodeContents(item.firstChild!);
    const [words, box] = [range.getBoundingClientRect(), item.getBoundingClientRect()];
    return `${item.firstChild!.textContent!.trim()} ${words.left - box.left < box.right - words.right ? "left" : "right"}`;
  }));
  expect(sides).toEqual(["outer left", "داخلي right", "ثالث right", "inner left"]);
});
