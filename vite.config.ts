import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

/**
 * The <meta name="description"> from index.html, repeated here because the web-app manifest
 * needs its own copy. tests/head-contract.test.ts fails if the two ever drift.
 */
const DESCRIPTION =
  "Write or drop Markdown and export beautiful, page-break-safe PDFs for research and code documents. Live split-pane preview; everything runs in your browser.";

// MDviewer is a single-page, local-first static app. No framework plugin needed.
// Heavy, browser-only libraries (pagedjs, mermaid, the PDF fallback) are dynamic-
// imported at the point of use so the initial bundle stays small.
export default defineConfig({
  root: ".",
  plugins: [
    VitePWA({
      // "prompt", never "autoUpdate". A new deployment must not swap the bundle out from
      // under a live document: pagination and export run against modules already in memory,
      // and an unattended reload would discard the user's unsaved Markdown. The user decides
      // when to take the update (src/main.ts renders the prompt).
      registerType: "prompt",
      // The entries register the worker themselves via virtual:pwa-register (src/main.ts
      // for `/`, src/desktop/pwa.ts for `/desktop.html`), so the plugin must not also
      // inject a registration snippet.
      injectRegister: null,
      // Default (disabled in dev) on purpose: `npm run dev` behaviour is unchanged, and no
      // service worker can shadow a hot module update.
      devOptions: { enabled: false },
      // The `png` glob below already precaches everything in public/icons; letting the plugin
      // add the manifest icons a second time only produces duplicate precache entries.
      includeManifestIcons: false,
      manifest: {
        id: "/",
        name: "MDviewer",
        short_name: "MDviewer",
        description: DESCRIPTION,
        lang: "en",
        start_url: "/",
        scope: "/",
        display: "standalone",
        // The manifest is static, so this stays the light default even though the
        // tab's <meta name="theme-color"> follows the screen theme at runtime
        // (src/app/themeColor.ts): manifest-driven installed chrome stays light
        // while the in-page meta tracks the theme once the page boots. Mirrors
        // the light --bg-toolbar token.
        theme_color: "#ffffff",
        background_color: "#f3f4f6",
        // The installed PWA can be launched with local files (W1; browser.ts consumes
        // `launchQueue.setConsumer`). Keep this list to the two everyday document kinds:
        // Markdown and PDF. Data/text files open through the in-app picker and drops.
        file_handlers: [
          {
            action: "/",
            accept: {
              "text/markdown": [".md", ".markdown"],
              "application/pdf": [".pdf"],
            },
          },
        ],
        icons: [
          { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          {
            src: "/icons/maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        // The whole point of an offline MDviewer is that the *features* work offline, not just
        // the shell. Paged.js, Mermaid, jsPDF/html2canvas-pro, the curated Shiki grammars and
        // the KaTeX web fonts are all lazily imported on user action, so precaching only the
        // entry chunk would produce an app that looks fine offline until the moment somebody
        // presses Print or writes some math. The PDFium engine is the same case: src/pdf/
        // engine.ts fetches the emitted `assets/pdfium-*.wasm` (~4.4 MiB) by URL the first
        // time a PDF opens, so `.wasm` is precached too or opening a PDF offline fails.
        // Everything the build emits in these formats is precached; .woff/.ttf are
        // deliberately excluded because the es2022 build target implies universal woff2
        // support and they would double the payload for nothing.
        globPatterns: ["**/*.{js,css,html,svg,png,woff2,wasm}"],
        // The entry chunk is ~1.6 MB and some Mermaid/Shiki chunks are large; Workbox's 2 MiB
        // default would silently drop whichever file crosses it and quietly break offline for
        // that feature. 8 MiB keeps real headroom over the largest emitted assets — the
        // ~4.4 MiB PDFium wasm and the entry/Mermaid chunks.
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
        // A single-page app: any offline navigation resolves to the shell, except the
        // separate HTML entries /desktop.html (Tauri/webhost shell alias) and /app.html (the
        // original workspace app), which are their own precached entries. Without the
        // denylist the navigation route serves index.html for them even after the worker is
        // active (Codex P1 on #357).
        navigateFallback: "index.html",
        navigateFallbackDenylist: [/\/desktop\.html$/, /\/app\.html$/],
        // Required for the update prompt to work, not a nicety. In "prompt" mode the reload is
        // driven by a `controlling` event, which only fires for a page the worker controls.
        // Without clientsClaim the very first (uncontrolled) page load can show the prompt but
        // never act on it: skipWaiting activates the new worker, nothing claims the open page,
        // and the toast sticks on "Updating MDviewer…" forever. Claiming also means a
        // first-time visitor is offline-ready immediately rather than after a reload.
        // Note this is NOT skipWaiting: a waiting update still waits for the user.
        clientsClaim: true,
        // Drop precaches from superseded deployments instead of accumulating them.
        cleanupOutdatedCaches: true,
        // NO runtimeCaching. The only cross-origin requests are the Pulseboard SDK's calls to its
        // collector (never cached), and a runtime cache rule is exactly the seam through which
        // a document request would later creep in.
        runtimeCaching: [],
      },
    }),
  ],
  // Web parity W2b: index.html is the companion shell on the browser host
  // (src/desktop/native.ts). desktop.html stays the shell entry for the Windows/webhost
  // builds, and app.html keeps the original workspace app at its own URL for tests and
  // fallback. REGISTER_SW is this build only: src/desktop/pwa.ts registers the worker from
  // the shell entry, while vite.desktop.config.ts defines it "0" and stubs
  // virtual:pwa-register, so the Windows/webhost bundles register nothing.
  define: {
    "import.meta.env.VITE_MDV_BROWSER_HOST": JSON.stringify("1"),
    "import.meta.env.VITE_MDV_REGISTER_SW": JSON.stringify("1"),
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: { input: { app: "app.html", main: "index.html", shell: "desktop.html" } },
    // Public deployments should not publish the full source tree. Opt in when a
    // debugging build specifically needs source maps.
    sourcemap: process.env.SOURCE_MAPS === "true",
  },
  server: {
    port: 5180,
    strictPort: false,
  },
  preview: {
    // 5181 keeps `vite preview` from colliding with a dev server on 5180. NOTE: the e2e
    // suite (playwright.config.ts) runs preview with an explicit `--port 5180 --strictPort`
    // that overrides this — keep that flag if you ever wire preview into e2e elsewhere.
    port: 5181,
  },
});
