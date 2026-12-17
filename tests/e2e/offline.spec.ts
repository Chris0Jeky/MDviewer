/**
 * The offline guarantee.
 *
 * A service worker that precaches only the entry chunk produces an app that *looks* like it
 * works offline: the shell paints, the empty state appears, and then the first Print, the
 * first fenced code block or the first equation fails, because Paged.js, Mermaid, the Shiki
 * grammars, jsPDF and the KaTeX fonts are all dynamically imported on demand. That failure
 * mode is invisible to every other test in the suite.
 *
 * So this spec does not assert "the page loaded". It drives a real document through the full
 * render+paginate pipeline with the network cut, which can only succeed if the lazily
 * imported chunks and the font files were genuinely precached.
 *
 * It runs against the built bundle only — `dist/sw.js` does not exist in dev, where the PWA
 * plugin is deliberately disabled so hot module replacement is never shadowed by a worker:
 *
 *   npm run build
 *   E2E_TARGET=preview E2E_PORT=5283 npx playwright test tests/e2e/offline.spec.ts
 */
import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { linkedDocument } from "../helpers/pdfCorpus";
import { waitForPagination } from "../helpers/pagedDom";

const IS_PREVIEW = process.env.E2E_TARGET === "preview";

test.describe("offline: the built app works with the network cut", () => {
  test.skip(
    !IS_PREVIEW,
    "The service worker is only emitted by `vite build` — run with E2E_TARGET=preview after `npm run build`.",
  );

  test("paginates a document with no network access", async ({ page, context, baseURL }) => {
    // Watch every request the app makes, so the local-first claim is checked on the way past
    // rather than assumed. Anything cross-origin is a contract breach regardless of whether
    // this test would otherwise pass.
    const ownOrigin = new URL(baseURL!).origin;
    const foreignRequests: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.protocol.startsWith("http") && url.origin !== ownOrigin) {
        foreignRequests.push(request.url());
      }
    });

    await page.goto("/");

    // `navigator.serviceWorker.ready` resolves once the registration has an ACTIVE worker.
    // Activation only happens after install succeeds, and install is held open by Workbox's
    // precaching — so this is also the signal that the precache is fully populated.
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));

    await context.setOffline(true);
    await page.reload();

    // A navigation to an in-scope URL is handled by the active worker even though the first
    // load was uncontrolled, so this page is served entirely from the precache.
    await expect
      .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), {
        timeout: 10_000,
      })
      .toBe(true);
    await expect(page.locator("#app")).toBeVisible();

    // Positive proof the network is actually cut (not merely a controller present):
    // an uncached path resolves online but rejects offline.
    const netState = await page.evaluate(() =>
      fetch(`/__offline-probe-${Date.now()}`)
        .then((r) => `online-${r.status}`)
        .catch(() => "offline"),
    );
    expect(netState).toBe("offline");

    // The bundled sample is a string constant in the entry chunk, but rendering it pulls in
    // Shiki grammars, KaTeX (fonts included), Mermaid and finally Paged.js — the four lazy
    // paths that a shell-only precache would break.
    await page.evaluate(() => window.__mdviewer!.loadSample());
    const pageCount = await waitForPagination(page);
    expect(pageCount, "no .pagedjs_page sheets offline — the Paged.js chunk was not precached").toBeGreaterThan(0);

    const host = page.locator("#paged-output");
    await expect(host.locator(".pagedjs_page").first()).toBeVisible();
    // Syntax highlighting proves the curated Shiki grammar chunks resolved offline.
    await expect(host.locator(".shiki").first()).toBeVisible();
    // KaTeX proves both its chunk and its woff2 faces are in the precache.
    await expect(host.locator(".katex").first()).toBeVisible();
    // Mermaid renders to SVG asynchronously through its own large chunk graph.
    await expect(host.locator("figure.mermaid-figure svg").first()).toBeVisible();

    expect(foreignRequests, "MDviewer must never request a cross-origin URL").toEqual([]);
  });

  /**
   * Visit `/desktop.html` directly (never passing through `/`), wait for its worker to be
   * active, cut the network and reload. The shell's registration module
   * (`src/desktop/pwa.ts`, web build only) must have installed the worker from this entry
   * alone, and the shell must come back controlled, ready and genuinely offline.
   */
  async function visitShellOffline(page: Page, context: BrowserContext): Promise<void> {
    await page.goto("/desktop.html");
    await expect(page.locator("html")).toHaveAttribute("data-shell", "ready");
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await context.setOffline(true);
    await page.reload();
    await expect
      .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), { timeout: 10_000 })
      .toBe(true);
    await expect(page.locator("html")).toHaveAttribute("data-shell", "ready");
    const netState = await page.evaluate(() =>
      fetch(`/__offline-probe-${Date.now()}`)
        .then((r) => `online-${r.status}`)
        .catch(() => "offline"),
    );
    expect(netState, "the reload must really have happened with the network cut").toBe("offline");
  }

  test("the companion shell registers the service worker on a direct visit and works offline", async ({ page, context }) => {
    test.setTimeout(120_000);
    await visitShellOffline(page, context);
    // Not just a painted shell: the bundled sample renders through the reader's lazy
    // chunks, which resolves only from the precache with no network.
    await page.locator("#reader-sample").click();
    await expect(page.locator("#reader-document")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator("#reader-document h1")).toHaveText("MDviewer — Sample Document");
  });

  test("navigating from the main app to the companion shell is not swallowed by the navigation fallback", async ({ page, context }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await page.reload();
    await expect
      .poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null), { timeout: 10_000 })
      .toBe(true);
    await context.setOffline(true);
    // The active worker's navigation fallback must not serve index.html for /desktop.html;
    // the shell comes from the precached entry and boots (Codex P1 on #357).
    await page.goto("/desktop.html");
    await expect(page.locator("html")).toHaveAttribute("data-shell", "ready");
    await expect(page.locator("#reader-shell")).toBeVisible();
  });

  test("opens a PDF offline through the precached PDFium engine", async ({ page, context }) => {
    test.setTimeout(180_000);
    const wasmResponses: string[] = [];
    page.on("response", (response) => {
      if (/\/assets\/pdfium-[^/]+\.wasm$/.test(new URL(response.url()).pathname)) {
        wasmResponses.push(`${response.status()}:${response.fromServiceWorker()}`);
      }
    });
    await visitShellOffline(page, context);
    // The shell's file input on the browser host: the PDF opens as a copy and its engine
    // fetch must resolve from the precache — there is no network left to fetch it from.
    await page.locator("#reader-file-input").setInputFiles({
      name: "linked.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from(linkedDocument()),
    });
    const view = page.locator("#reader-pdf .pdf-view");
    await expect(view.locator(".pdf-page"), "PDFium wasm was not precached, so no PDF page rendered offline").toHaveCount(2, { timeout: 30_000 });
    await expect(view.locator(".pdf-page").first().locator("canvas")).toBeVisible();
    await expect(view.locator(".pdf-page").first().locator(".pdf-text")).toContainText("Hello PDF world");
    expect(wasmResponses, "the wasm must be served by the service worker (200/fromServiceWorker)").toContain("200:true");
  });
});
