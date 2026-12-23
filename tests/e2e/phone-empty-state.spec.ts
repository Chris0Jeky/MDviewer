import { test, expect } from "@playwright/test";
import { waitForPagination } from "../helpers/pagedDom";

for (const viewport of [{ width: 320, height: 844 }, { width: 390, height: 600 }, { width: 844, height: 390 }]) {
  test(`welcome heading and keyboard actions are reachable at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/");
    const welcome = page.locator("#empty-state");
    await expect(welcome).toBeVisible();
    const canvasBox = (await page.locator("#canvas").boundingBox())!;
    const heading = (await welcome.locator(".empty-title").boundingBox())!;
    expect(heading.y).toBeGreaterThanOrEqual(canvasBox.y);
    expect(await welcome.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: test.info().outputPath(`welcome-${viewport.width}-${viewport.height}.png`) });

    // Focus must reveal each action even when the card is taller than its pane.
    const choose = welcome.getByRole("button", { name: "Choose file…", exact: true });
    await choose.focus();
    await expect(choose).toBeFocused();
    const picker = page.waitForEvent("filechooser");
    await choose.press("Enter");
    await picker;

    const sample = welcome.getByRole("button", { name: "Try a sample document", exact: true });
    await sample.focus();
    await expect(sample).toBeFocused();
    const button = (await sample.boundingBox())!;
    expect(button.y).toBeGreaterThanOrEqual(canvasBox.y);
    expect(button.y + button.height).toBeLessThanOrEqual(canvasBox.y + canvasBox.height + 1);
    await sample.press("Enter");
    expect(await waitForPagination(page)).toBeGreaterThan(0);
    await expect(welcome).toBeHidden();
    await page.emulateMedia({ media: "print" });
    await expect(welcome).toBeHidden();
  });
}

// The two example pages claim that the code did not fit on the first: the room left there must be
// smaller than the code. Side by side in a wide pane, one above the other in a narrow one.
for (const { width, height, stacked } of [{ width: 1280, height: 800, stacked: false }, { width: 390, height: 844, stacked: true }, { width: 320, height: 640, stacked: true }]) {
  test(`the example pages tell the truth at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/");
    const proof = page.locator("#empty-state .empty-proof");
    const [first, second] = [(await proof.locator(".proof-sheet").nth(0).boundingBox())!, (await proof.locator(".proof-sheet").nth(1).boundingBox())!];
    expect(second.y >= first.y + first.height).toBe(stacked);
    const room = await proof.locator(".proof-first").evaluate((sheet) => {
      const text = [...sheet.querySelectorAll("p")].at(-1)!.getBoundingClientRect();
      return sheet.getBoundingClientRect().bottom - parseFloat(getComputedStyle(sheet).paddingBottom) - text.bottom;
    });
    const code = proof.locator("pre");
    expect(room).toBeGreaterThan(0);
    expect(room).toBeLessThan((await code.boundingBox())!.height);
    expect(await code.evaluate(el => el.scrollWidth - el.clientWidth), "no line of the code is cut off").toBeLessThanOrEqual(0);
    // A picture: a screen reader gets the caption, not the sample text.
    await expect(proof).toHaveAttribute("aria-hidden", "true");
    await expect(page.locator("#empty-state .empty-caption")).toHaveText(/never cut in two\. Here it moves to the next page whole/);
  });
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 320, height: 640 }]) {
  test(`a skipped file's warning does not cover the welcome heading at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/");
    await expect(page.locator("#empty-state")).toBeVisible();
    await page.setInputFiles("#file-input", { name: "Screenshot of the greenhouse plan 2026-12-23 142501.png", mimeType: "image/png", buffer: Buffer.from("x") });
    const warning = page.locator("#warning-banner");
    await expect(warning).toBeVisible();
    await expect.poll(async () => {
      const box = (await warning.boundingBox())!;
      return (await page.locator("#empty-state .empty-title").boundingBox())!.y - (box.y + box.height);
    }).toBeGreaterThanOrEqual(8);
  });
}
