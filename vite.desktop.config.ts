import { defineConfig } from "vite";
import { readFileSync } from "node:fs";
import { oneCopy } from "./vite.one-copy.ts";

const config = JSON.parse(readFileSync(new URL("./src-tauri/tauri.conf.json", import.meta.url), "utf8")) as {
  app: { security: { csp: string; devCsp: string } };
};

// No service worker or telemetry script. The same CSP is exercised by browser QA.
// `--mode webhost` builds the same shell on the browser host (src/desktop/native.ts); the Windows
// build never uses that mode, so its bundle does not contain the browser host.
export default defineConfig(({ mode }) => ({
  // Defined in every mode, so an inherited environment variable can never change the Windows bundle.
  // REGISTER_SW is "0" in every mode here: src/desktop/pwa.ts (loaded by desktop.html) folds
  // its registration away and virtual:pwa-register resolves to the stub below, because this
  // config has no VitePWA plugin and these bundles must never register a service worker.
  define: {
    "import.meta.env.VITE_MDV_BROWSER_HOST": JSON.stringify(mode === "webhost" ? "1" : "0"),
    "import.meta.env.VITE_MDV_REGISTER_SW": JSON.stringify("0"),
  },
  publicDir: false,
  plugins: [oneCopy(), {
    name: "desktop-pwa-register-stub",
    resolveId(id) { return id === "virtual:pwa-register" ? "\0mdviewer-pwa-register-stub" : undefined; },
    load(id) { return id === "\0mdviewer-pwa-register-stub" ? "export function registerSW() { return () => Promise.resolve(false); }\n" : undefined; },
  }, {
    name: "desktop-content-security-policy",
    transformIndexHtml(html, context) {
      const csp = context.server ? config.app.security.devCsp : config.app.security.csp;
      return html.replace("<head>", `<head>\n<meta http-equiv="Content-Security-Policy" content="${csp.replaceAll('"', "&quot;")}">`);
    },
  }],
  build: { outDir: "dist-desktop", target: "es2022", rollupOptions: { input: "desktop.html" } },
  server: { host: "127.0.0.1", port: 5182, strictPort: true },
  preview: { host: "127.0.0.1", port: 5183, strictPort: true },
}));
