// @vitest-environment node
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isNoticeFile } from "../scripts/lib/noticeFiles.mjs";

describe("licence files collected for the shipped bundle", () => {
  it("takes licences and the notices of code bundled into a package", () => {
    const taken = ["LICENSE", "licence.md", "COPYING", "NOTICE.txt", "THIRD_PARTY_NOTICES", "ThirdPartyNotices.txt", "THIRD-PARTY-LICENSE"];
    expect(taken.filter(isNoticeFile)).toEqual(taken);
    expect(["README.md", "package.json", "third-party.js", "index.js"].filter(isNoticeFile)).toEqual([]);
  });

  // Mermaid 13 bundles d3, venn.js and others and names them only in this file.
  it("takes Mermaid's own third-party notices", () => {
    expect(readdirSync("node_modules/mermaid").filter(isNoticeFile)).toContain("THIRD_PARTY_NOTICES");
  });
});
