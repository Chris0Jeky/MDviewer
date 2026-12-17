import { defineConfig, devices } from "@playwright/test";

// Build first with npm run webhost:build. The companion shell on the browser host (web parity W1):
// Chromium saves through the File System Access API; Firefox proves the file-input and download fallback.
const port = Number(process.env.WEBHOST_E2E_PORT ?? "5187");
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error(`WEBHOST_E2E_PORT must be an integer between 1 and 65535; received ${process.env.WEBHOST_E2E_PORT}`);
}
const baseURL = `http://127.0.0.1:${port}/desktop.html`;
// Local runs get a bounded worker count (shared host-wide lock: scripts/e2e-lock.mjs, #362).
const localWorkers = Number(process.env.PLAYWRIGHT_WORKERS ?? "2");
if (!Number.isInteger(localWorkers) || localWorkers < 1) {
  throw new Error(`PLAYWRIGHT_WORKERS must be a positive integer; received ${process.env.PLAYWRIGHT_WORKERS}`);
}

export default defineConfig({
  outputDir: "test-results/webhost",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : localWorkers,
  timeout: 60_000,
  reporter: process.env.CI ? "github" : "list",
  use: { baseURL, trace: "on-first-retry", screenshot: "only-on-failure" },
  webServer: {
    command: `npx vite preview --config vite.desktop.config.ts --outDir dist-webhost --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [
    { name: "webhost-chromium", testDir: "tests/webhost-e2e", use: { ...devices["Desktop Chrome"] } },
    { name: "webhost-firefox", testDir: "tests/webhost-e2e", use: { ...devices["Desktop Firefox"] } },
    // The whole Windows shell suite on the browser host (web parity W2a). Specs that fake the
    // Tauri host (fakeHost.ts) keep running the Tauri host, as they do in the desktop config.
    { name: "webhost-desktop", testDir: "tests/desktop-e2e", use: { ...devices["Desktop Chrome"] } },
  ],
});
