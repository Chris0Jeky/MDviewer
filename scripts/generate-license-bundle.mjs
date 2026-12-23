import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isNoticeFile } from "./lib/noticeFiles.mjs";
import {
  gitMetadataProbe,
  resolveArchiveIdentity,
  resolveBuildRevision,
  sourceNotice,
} from "./lib/revision.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const lock = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
const outputName = process.argv[2] ?? "dist";
if (!["dist", "dist-desktop"].includes(outputName)) throw new Error("Unknown distribution directory");
const outDir = join(repoRoot, outputName);

if (!existsSync(outDir)) {
  throw new Error(`${outputName}/ does not exist; run this script after the Vite build`);
}

copyFileSync(join(repoRoot, "LICENSE"), join(outDir, "LICENSE.txt"));
copyFileSync(
  join(repoRoot, "THIRD_PARTY_NOTICES.md"),
  join(outDir, "THIRD_PARTY_NOTICES.md"),
);

// Building from a GitHub ZIP or `git archive` is a supported way to build a GPL-licensed
// project, and such a tree has no `.git` (and may have no `git` binary at all). That case
// is detected from the filesystem, before Git is ever spawned, so the documented
// `npm run build` still produces a distribution — labelled honestly as an archive build.
// Inside a real repository, a failing `git` command fails the build instead: it cannot
// prove the tree is clean, and a mislabelled dirty build is worse than a loud error.
const revision = resolveBuildRevision({
  env: process.env,
  // `.git` is a directory in a normal clone and a file in a worktree or submodule. The
  // probe distinguishes "not there" from "cannot be read"; only the former is an archive.
  hasGitMetadata: gitMetadataProbe(join(repoRoot, ".git"), (path) => statSync(path)),
  runGit: (args) =>
    execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
});

// A `null` revision means "built from a source archive" (a git failure inside a real
// repository throws instead of returning null). Only then is a supplied out-of-band
// archive identifier meaningful; inside a Git tree HEAD names the source exactly.
const archiveId = revision === null ? resolveArchiveIdentity({ env: process.env }) : null;
writeFileSync(join(outDir, "SOURCE.txt"), sourceNotice(revision, archiveId));

const sections = [];
for (const [packagePath, metadata] of Object.entries(lock.packages ?? {}).sort(([a], [b]) =>
  a.localeCompare(b),
)) {
  if (!packagePath.startsWith("node_modules/")) continue;
  const packageDir = join(repoRoot, packagePath);
  if (!existsSync(packageDir)) continue;

  const packageJsonPath = join(packageDir, "package.json");
  const packageJson = existsSync(packageJsonPath)
    ? JSON.parse(readFileSync(packageJsonPath, "utf8"))
    : {};
  const name = packageJson.name ?? packagePath.replace(/^.*node_modules\//, "");
  const version = packageJson.version ?? metadata.version ?? "unknown";
  const declared = packageJson.license ?? metadata.license ?? "not declared";
  const noticeFiles = readdirSync(packageDir)
    .filter(isNoticeFile)
    .sort();

  const texts = noticeFiles.map((file) => {
    const body = readFileSync(join(packageDir, file), "utf8").trim();
    return `--- ${file} ---\n${body}`;
  });
  sections.push(
    [`## ${name}@${version}`, `Declared licence: ${declared}`, ...texts, ""].join("\n\n"),
  );
}

// Libraries compiled into a dependency's binary (PDFium's wasm) ship no notice files of their own.
// A missing file fails the build: PDFium must not ship without these notices.
const compiledNotices = join(repoRoot, "docs", "licenses", "PDFIUM_THIRD_PARTY_NOTICES.txt");
sections.push(["## Compiled into @embedpdf/pdfium (pdfium.wasm)", readFileSync(compiledNotices, "utf8").trim(), ""].join("\n\n"));

writeFileSync(
  join(outDir, "THIRD_PARTY_LICENSES.txt"),
  [
    "Third-party licence texts for the installed MDviewer dependency tree.",
    "Generated deterministically from package-lock.json and node_modules during the build.",
    "",
    ...sections,
  ].join("\n"),
);
