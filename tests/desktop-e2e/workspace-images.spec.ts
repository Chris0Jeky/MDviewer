import { deflateSync } from "node:zlib";
import { test, expect, documentTabs, openPdf, readyReader, readyWorkspace } from "./helpers";
import { installFakeHost } from "./fakeHost";

/** An invented solid-colour PNG, built here so the fixture is readable rather than a blob. */
function swatch(width: number, height: number): string {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x60)]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

const TEXT = "# Pictures\n\n![A tall swatch](img/swatch.png)\n\n![Gone](img/missing.png)\n\nAfter the pictures.\n";

test("a README's logo in two versions shows the one for the theme, and the pages the light one", async ({ page }) => {
  const text = `# Logo

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="img/dark.png">
  <img alt="Logo" src="img/light.png">
</picture>

![Badge](img/light.png#gh-light-mode-only) ![Badge](img/gone.png#gh-dark-mode-only)
`;
  await installFakeHost(page, { pending: [["readme.md", text]], assets: { "img/light.png": swatch(48, 40), "img/dark.png": swatch(48, 60) } });
  await page.goto("/desktop.html");
  await readyReader(page, "Logo");
  const logo = page.locator('#reader-document img[alt="Logo"]');
  const missing = page.locator("#reader-document .missing-image");
  await expect(logo.nth(1)).toHaveAttribute("src", /^blob:/);
  await expect(logo.nth(0)).toBeVisible();
  await expect(logo.nth(1)).toBeHidden();
  await expect(missing).toHaveCount(1);
  await expect(missing).toBeHidden();
  await expect(page.getByText(/Blocked/)).toHaveCount(0);
  await page.evaluate(() => document.documentElement.setAttribute("data-app-theme", "dark"));
  await expect(logo.nth(0)).toBeHidden();
  await expect(logo.nth(1)).toBeVisible();
  await expect(missing).toBeVisible();

  await openPdf(page);
  await readyWorkspace(page, text);
  const pages = page.locator("#paged-output");
  await expect(pages.locator('img[alt="Logo"]')).toHaveCount(1);
  await expect(pages.locator('img[alt="Logo"]')).toBeVisible();
  await expect(pages.locator(".missing-image")).toHaveCount(0);
});

test("the paginated workspace shows the local images the reader shows, through the same scoped read", async ({ page }) => {
  await installFakeHost(page, { pending: [["pictures.md", TEXT]], assets: { "img/swatch.png": swatch(48, 320) } });
  await page.goto("/desktop.html");
  await readyReader(page, "Pictures");
  const readerImage = page.locator('#reader-document img[alt="A tall swatch"]');
  await expect(readerImage).toHaveAttribute("src", /^blob:/);
  // In place of the image that did not load, both views show its description, name and reason.
  const missing = "Gone (img/missing.png could not be loaded)";
  await expect(page.locator("#reader-document .missing-image")).toHaveText([missing]);
  await expect(page.locator("#reader-document .missing-image")).toBeVisible();

  await openPdf(page);
  await readyWorkspace(page, TEXT);
  const pages = page.locator("#paged-output");
  const image = pages.locator('img[alt="A tall swatch"]');
  await expect(image).toHaveAttribute("src", /^blob:/);
  await expect(image).toBeVisible();
  await expect(pages.locator(".missing-image")).toHaveText([missing]);
  await expect(pages.locator(".missing-image")).toBeVisible();
  // Loaded before pagination measured it: the decoded image fills its box on the page.
  const size = await image.evaluate((img: HTMLImageElement) => ({
    natural: img.naturalHeight, complete: img.complete, height: img.getBoundingClientRect().height,
  }));
  expect(size).toMatchObject({ natural: 320, complete: true });
  expect(size.height).toBeGreaterThan(100);
  // A file the host refuses stays an inert placeholder with its own alt text, never a request.
  await expect(pages.locator('img[alt="Gone"][data-local-src="img/missing.png"]:not([src])')).toHaveCount(1);

  // The workspace asks only through read_asset, with the document's own token and the relative src.
  const reads = await page.evaluate(() => window.__fake.calls.filter(([cmd]) => cmd === "read_asset").map(([, args]) => args));
  expect(reads.length).toBeGreaterThan(0);
  for (const args of reads) {
    expect(Object.keys(args).sort()).toEqual(["src", "token"]);
    expect(args.token).toMatch(/^p1/);
    expect(["img/swatch.png", "img/missing.png"]).toContain(args.src);
  }
});

test("Save As into another folder repaginates with that folder's images", async ({ page }) => {
  // The same reference names a different picture in each folder: 320 px tall here, 160 px there.
  const saved = "s".repeat(32);
  await installFakeHost(page, {
    pending: [["pictures.md", TEXT]], saveAs: { name: "pictures.md", dir: "C:/elsewhere" },
    assets: { "img/swatch.png": swatch(48, 320), [`${saved}|img/swatch.png`]: swatch(48, 160) },
  });
  await page.goto("/desktop.html");
  await readyReader(page, "Pictures");
  await openPdf(page);
  await readyWorkspace(page, TEXT);
  const image = page.locator('#paged-output img[alt="A tall swatch"]');
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalHeight)).toBe(320);

  await page.locator("#editor-input").focus();
  await page.keyboard.press("Control+Shift+s");
  await expect.poll(() => page.evaluate(() => window.__fake.calls.some(([cmd]) => cmd === "save_document_as"))).toBe(true);
  await expect(documentTabs(page)).toHaveText(["pictures.md"]);
  // Same name and text, new folder: the pages are rebuilt from the new file's images.
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalHeight), { timeout: 30_000 }).toBe(160);
  const tokens = await page.evaluate(() => window.__fake.calls.filter(([cmd]) => cmd === "read_asset").map(([, args]) => args.token));
  expect(tokens).toContain("s".repeat(32));
});
