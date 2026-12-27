// @vitest-environment node
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
}
const read = (path: string): string => readFileSync(path, "utf8");
const workflowSteps = (workflow: string, job: string): Step[] =>
  (parse(read(`.github/workflows/${workflow}.yml`)) as { jobs: Record<string, { steps: Step[] }> }).jobs[job]!.steps;

const shared = "./.github/actions/cache-chromium";

describe("Chromium-only CI cache", () => {
  it.each([["ci", "e2e"], ["deploy", "e2e"], ["desktop", "reader"]])(
    "%s %s restores the same scoped browser bundle before the pinned installer",
    (workflow, job) => {
      const steps = workflowSteps(workflow, job);
      const at = steps.findIndex(step => step.uses === shared);
      expect(at).toBeGreaterThan(0);
      expect(steps.slice(0, at).some(step => step.run?.includes("npm ci"))).toBe(true);
      expect(steps[at + 1]!.run).toBe("bash scripts/ci/install-playwright.sh chromium");
    },
  );

  it("does not reuse a Chromium-only cache as if Firefox or native coverage had passed", () => {
    expect(workflowSteps("ci", "webhost").some(step => step.uses === shared)).toBe(false);
    expect(workflowSteps("ci", "authoring").some(step => step.uses === shared)).toBe(false);
    expect(workflowSteps("desktop", "windows").some(step => step.uses === shared)).toBe(false);
    expect(read("scripts/ci/install-playwright.sh")).toContain('npx playwright install --with-deps "$@"');
  });

  it("only restores the exact cache key and keeps browser OS installation outside the cache action", () => {
    const steps = (parse(read(".github/actions/cache-chromium/action.yml")) as { runs: { steps: Step[] } }).runs.steps;
    const cache = steps.find(step => step.uses?.startsWith("actions/cache@"));
    expect(cache?.with).toEqual({ path: "~/.cache/ms-playwright", key: "${{ steps.key.outputs.key }}" });
    expect(cache?.if).toContain("steps.key.outputs.key != ''");
    expect(steps.some(step => step.run?.includes("playwright install"))).toBe(false);
  });

  it("names the installed lockfile's Playwright core version, browser manifest, Ubuntu image and CPU architecture", () => {
    const require = createRequire(import.meta.url);
    const core = require.resolve("playwright-core/package.json");
    const version = (JSON.parse(read(core)) as { version: string }).version;
    const digest = createHash("sha256").update(readFileSync(join(dirname(core), "browsers.json"))).digest("hex");
    const result = spawnSync(process.execPath, ["scripts/ci/playwright-chromium-cache.mjs"], {
      encoding: "utf8",
      env: { ...process.env, ImageOS: "ubuntu24", PLAYWRIGHT_BROWSERS_PATH: "" },
    });
    expect(result.status).toBe(0);
    if (process.platform === "linux") {
      expect(result.stdout.trim()).toBe(`key=mdviewer-chromium-v2-linux-${process.arch}-ubuntu24-${version}-${digest}`);
    } else expect(result.stdout.trim()).toBe("key=");
  });

  it("does not match another Ubuntu image family", () => {
    const at = (ImageOS: string): string => spawnSync(process.execPath, ["scripts/ci/playwright-chromium-cache.mjs"], {
      encoding: "utf8",
      env: { ...process.env, ImageOS, PLAYWRIGHT_BROWSERS_PATH: "" },
    }).stdout.trim();
    if (process.platform === "linux") {
      expect(at("ubuntu26")).toContain("-ubuntu26-");
      expect(at("ubuntu24")).not.toBe(at("ubuntu26"));
    } else expect(at("ubuntu26")).toBe("key=");
  });

  it.each([{ ImageOS: "" }, { ImageOS: "invalid\nimage" }, { PLAYWRIGHT_BROWSERS_PATH: "0" }])(
    "skips caching rather than using an ambiguous scope or path (%j)",
    patch => {
      const result = spawnSync(process.execPath, ["scripts/ci/playwright-chromium-cache.mjs"], {
        encoding: "utf8",
        env: { ...process.env, ImageOS: "ubuntu24", PLAYWRIGHT_BROWSERS_PATH: "", ...patch },
      });
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe("key=");
    },
  );
});
