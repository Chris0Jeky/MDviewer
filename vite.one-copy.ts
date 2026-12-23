import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const file = (path: string) => fileURLToPath(new URL(`./node_modules/${path}`, import.meta.url));

/**
 * KaTeX and markdown-it each ship an `import` and a `require` build. We import them, and a plugin
 * of each requires it, so the bundle held both: about 120 KB (compressed) more on every page.
 * Point both at one file. markdown-it-attrs calls what it requires, which only the CommonJS file
 * allows; the KaTeX plugin accepts either.
 */
const COPIES: Record<string, string> = {
  katex: file("katex/dist/katex.mjs"),
  "markdown-it": file("markdown-it/dist/markdown-it.cjs.js"),
};

export function oneCopy(): Plugin {
  return {
    name: "mdviewer-one-copy",
    apply: "build",
    enforce: "pre",
    resolveId(id) { return COPIES[id]; },
    // An update that brings a second copy back fails the build instead of passing unseen.
    buildEnd(error) {
      if (error) return;
      const ids = [...this.getModuleIds()].map(id => id.replaceAll("\\", "/"));
      for (const pattern of [/\/katex\/dist\/katex\.m?js$/, /\/markdown-it\/dist\/markdown-it\.[a-z.]+$/, /\/linkify-it\/build\/index\.[a-z.]+$/]) {
        const found = ids.filter(id => pattern.test(id));
        if (found.length > 1) this.error(`Two copies of one library in the bundle: ${found.join(", ")}`);
      }
    },
  };
}
