import { test as base, type Browser, type WorkerInfo } from "@playwright/test";

/** The warm-up's own budget, separate from (and never added to) any test's timeout. */
export const FIREFOX_WARM_UP_TIMEOUT_MS = 120_000;

/**
 * #363: on the Windows runners a fresh Firefox worker sometimes stalls on its first context and
 * page (7.9 s to create a context and 14.8 s to create a page, then a 22.7 s gap inside the first
 * `goto`, against 0.0 s and 0.2-0.4 s once warm), and the first test of that worker times out
 * though the app loaded. Each Firefox worker therefore opens a context, loads the project's
 * baseURL once and closes it before its first test, under its own budget. A stall is then
 * reported as a warm-up failure, not charged to whichever test happened to run first. Other
 * browsers skip it.
 */
export async function warmUpFirefox(browser: Browser, browserName: string, workerInfo: WorkerInfo): Promise<void> {
  if (browserName !== "firefox") return;
  const baseURL = workerInfo.project.use.baseURL;
  if (!baseURL) throw new Error("The Firefox warm-up needs the project's baseURL.");
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(baseURL, { waitUntil: "load" });
  } finally {
    await context.close();
  }
}

type WarmUp = { firefoxWarmUp: void };

/** `test` with the Firefox warm-up as an automatic worker fixture. */
export const test = base.extend<object, WarmUp>({
  firefoxWarmUp: [
    async ({ browser, browserName }, use, workerInfo) => {
      await warmUpFirefox(browser, browserName, workerInfo);
      await use();
    },
    { scope: "worker", auto: true, timeout: FIREFOX_WARM_UP_TIMEOUT_MS },
  ],
});

