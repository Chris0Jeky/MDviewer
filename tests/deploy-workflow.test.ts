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
    push?: { branches?: string[]; "paths-ignore"?: string[] };
    workflow_dispatch?: { inputs?: Record<string, unknown> };
  };
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job>;
};

function liveJob(): Job {
  const live = Object.values(workflow.jobs).find((job) => job.environment === "production");
  if (!live) throw new Error("no job uses the production environment");
  return live;
}

describe("deploy workflow (automatic promotion from main)", () => {
  it("runs on every push to main and only main", () => {
    expect(workflow.on.push?.branches).toEqual(["main"]);
  });

  it("skips only paths that never ship in the Pages build", () => {
    for (const pattern of workflow.on.push?.["paths-ignore"] ?? []) {
      expect(["docs/**", "autodoc/**", "*.md"]).toContain(pattern);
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
