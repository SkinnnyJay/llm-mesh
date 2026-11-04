#!/usr/bin/env node
/**
 * Asserts every test file in the working tree, committed or not, is type-checked by exactly one project.
 *
 * Test files were checked by nothing until tsconfig.tests.json existed, because
 * every package tsconfig includes `src/**` only. The same gap reopens silently
 * whenever a test lands somewhere the include patterns miss, so this asks tsc
 * itself which files each project actually loads rather than re-implementing
 * its glob semantics.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PROJECTS = ["tsconfig.tests.json", "devtools/mesh-lab/tsconfig.web.json"];

function loadedFiles(project) {
  const stdout = execFileSync(
    "npx",
    ["tsc", "-p", project, "--listFiles", "--noEmit"],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 1 << 28 },
  );
  return new Set(
    stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith(repoRoot) && !line.includes("node_modules"))
      .map((line) => path.relative(repoRoot, line)),
  );
}

// `--others --exclude-standard` alongside `--cached`: a test file that is not
// committed yet is exactly the one most likely to be missing from a project,
// and checking only tracked files reported "ok" while ignoring it. `--cached`
// still lists a file deleted from disk but not from the index; no project
// loads it, so it is dropped rather than reported as uncovered.
const testFiles = execFileSync("git", [
  "ls-files",
  "--cached",
  "--others",
  "--exclude-standard",
  "*.test.ts",
], {
  cwd: repoRoot,
  encoding: "utf8",
})
  .split("\n")
  .filter((file) => file !== "" && existsSync(path.join(repoRoot, file)));

const byProject = PROJECTS.map((project) => [project, loadedFiles(project)]);

const uncovered = [];
const duplicated = [];
for (const file of testFiles) {
  const owners = byProject.filter(([, files]) => files.has(file)).map(([name]) => name);
  if (owners.length === 0) uncovered.push(file);
  if (owners.length > 1) duplicated.push(`${file} (${owners.join(", ")})`);
}

if (uncovered.length > 0 || duplicated.length > 0) {
  for (const file of uncovered) {
    console.error(`not type-checked by any project: ${file}`);
  }
  for (const entry of duplicated) {
    console.error(`type-checked twice: ${entry}`);
  }
  process.exit(1);
}

console.log(`ok  ${testFiles.length} test files, each type-checked by one project`);
