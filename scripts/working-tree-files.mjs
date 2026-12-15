import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

export function workingTreeFiles(repoRoot, pattern) {
  return execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", pattern],
    { cwd: repoRoot, encoding: "utf8" },
  )
    .split("\n")
    .filter((file) => file !== "" && existsSync(path.join(repoRoot, file)));
}
