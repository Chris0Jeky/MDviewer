import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * Owner decision 2026-12-20: every push to main deploys automatically. These checks
 * pin the trigger and the locks that keep that safe: live uploads come from main only,
 * through the `production` environment, never overlapping.
 */
interface Job {
  if?: string;
  environment?: string;
}

const workflow = parse(readFileSync(".github/workflows/deploy.yml", "utf8")) as {
  on: {
    push?: { branches?: string[]; paths?: string[] };
    workflow_dispatch?: { inputs?: Record<string, unknown> };
  };
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job>;
};

/** GitHub's `paths` rule for the globs used here: the last matching pattern wins. */
function deploys(file: string): boolean {
  let included = false;
  for (const raw of workflow.on.push?.paths ?? []) {
    const negated = raw.startsWith("!");
    const glob = negated ? raw.slice(1) : raw;
    const source = glob
      .split("**")
      .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"))
      .join(".*");
    if (new RegExp(`^${source}$`).test(file)) included = !negated;
  }
  return included;
}

function liveJob(): Job {
  const live = Object.values(workflow.jobs).find((job) => job.environment === "production");
  if (!live) throw new Error("no job uses the production environment");
  return live;
}

describe("deploy workflow (automatic promotion from main)", () => {
  it("runs on every push to main and only main", () => {
    expect(workflow.on.push?.branches).toEqual(["main"]);
  });

  it("skips docs-only pushes but deploys every file the build ships", () => {
    // Every repo file under docs/ or at the root that a build script reads.
    const script = readFileSync("scripts/generate-license-bundle.mjs", "utf8");
    const shippedInputs = [...script.matchAll(/join\(repoRoot, ((?:"[^"]+",? ?)+)\)/g)].map((m) =>
      [...m[1]!.matchAll(/"([^"]+)"/g)].map((part) => part[1]).join("/"),
    );
    expect(shippedInputs).toEqual(
      expect.arrayContaining(["THIRD_PARTY_NOTICES.md", "docs/licenses/PDFIUM_THIRD_PARTY_NOTICES.txt"]),
    );
    for (const file of shippedInputs) expect(deploys(file), file).toBe(true);
    for (const file of ["src/app/App.ts", "package.json", ".github/workflows/deploy.yml"]) {
      expect(deploys(file), file).toBe(true);
    }
    for (const file of ["docs/design/RECOVERY.md", "autodoc/AGENT_INDEX.md", "README.md", "CHANGELOG.md"]) {
      expect(deploys(file), file).toBe(false);
    }
  });

  it("keeps the manual dispatch with dry_run", () => {
    expect(workflow.on.workflow_dispatch?.inputs).toHaveProperty("dry_run");
  });

  it("uploads only from main, through the production environment", () => {
    expect(liveJob().if).toContain("github.ref == 'refs/heads/main'");
    expect(liveJob().if).toContain("!inputs.dry_run");
  });

  it("never runs two promotions at once or cancels an upload", () => {
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
  });
});
